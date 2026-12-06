import array
import base64
import io
import json
import os
import sys
import wave


def _find_model_files(root):
    if not root or not os.path.isdir(root):
        return None
    candidates = [root]
    try:
        for name in sorted(os.listdir(root)):
            sub = os.path.join(root, name)
            if os.path.isdir(sub):
                candidates.append(sub)
    except OSError:
        pass

    for base in candidates:
        tokens = os.path.join(base, "tokens.txt")
        if not os.path.isfile(tokens):
            continue

        # 1) Matcha Chinese-English model (matcha-icefall-zh-en + vocos-16khz-univ.onnx)
        acoustic = os.path.join(base, "model-steps-3.onnx")
        if not os.path.isfile(acoustic):
            for fn in sorted(os.listdir(base)):
                if fn.endswith(".onnx") and "vocos" not in fn.lower():
                    acoustic = os.path.join(base, fn)
                    break

        vocoder_candidates = [
            os.path.join(base, "vocos-16khz-univ.onnx"),
            os.path.join(root, "vocos-16khz-univ.onnx"),
            os.path.join(os.path.dirname(base), "vocos-16khz-univ.onnx"),
        ]
        vocoder = ""
        for vc in vocoder_candidates:
            if os.path.isfile(vc):
                vocoder = vc
                break

        lexicon = os.path.join(base, "lexicon.txt")
        data_dir = os.path.join(base, "espeak-ng-data")
        dict_dir = os.path.join(base, "dict")
        fsts = []
        for fst_name in ("phone.fst", "date.fst", "number.fst", "new_heteronym.fst"):
            fp = os.path.join(base, fst_name)
            if os.path.isfile(fp):
                fsts.append(fp)

        if os.path.isfile(acoustic) and vocoder and os.path.isfile(lexicon):
            return {
                "kind": "matcha",
                "acoustic": acoustic,
                "vocoder": vocoder,
                "tokens": tokens,
                "lexicon": lexicon,
                "data_dir": data_dir if os.path.isdir(data_dir) else "",
                "dict_dir": dict_dir if os.path.isdir(dict_dir) else "",
                "rule_fsts": ",".join(fsts),
            }

        # 2) Generic VITS / Piper ONNX fallback model
        if os.path.isfile(acoustic):
            return {
                "kind": "vits",
                "model": acoustic,
                "tokens": tokens,
                "lexicon": lexicon if os.path.isfile(lexicon) else "",
                "data_dir": data_dir if os.path.isdir(data_dir) else "",
                "dict_dir": dict_dir if os.path.isdir(dict_dir) else "",
                "rule_fsts": ",".join(fsts),
            }
    return None


def _samples_to_wav_bytes(samples, sample_rate):
    pcm = array.array("h")
    for s in samples:
        if s > 1.0:
            v = 32767
        elif s < -1.0:
            v = -32768
        else:
            v = int(s * 32767.0)
        pcm.append(v)
    if sys.byteorder != "little":
        pcm.byteswap()
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(int(sample_rate))
        wf.writeframes(pcm.tobytes())
    return buf.getvalue()


def _emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _build_tts(sherpa_onnx, model_info, num_threads):
    if model_info["kind"] == "matcha":
        matcha_kwargs = {
            "acoustic_model": model_info["acoustic"],
            "vocoder": model_info["vocoder"],
            "lexicon": model_info["lexicon"],
            "tokens": model_info["tokens"],
            "noise_scale": 0.667,
            "length_scale": 1.0,
        }
        if model_info["data_dir"]:
            matcha_kwargs["data_dir"] = model_info["data_dir"]
        if model_info["dict_dir"]:
            matcha_kwargs["dict_dir"] = model_info["dict_dir"]
        model_cfg = sherpa_onnx.OfflineTtsModelConfig(
            matcha=sherpa_onnx.OfflineTtsMatchaModelConfig(**matcha_kwargs),
            num_threads=num_threads,
            provider="cpu",
            debug=False,
        )
    else:
        vits_kwargs = {
            "model": model_info["model"],
            "tokens": model_info["tokens"],
        }
        if model_info["lexicon"]:
            vits_kwargs["lexicon"] = model_info["lexicon"]
        if model_info["data_dir"]:
            vits_kwargs["data_dir"] = model_info["data_dir"]
        if model_info["dict_dir"]:
            vits_kwargs["dict_dir"] = model_info["dict_dir"]
        model_cfg = sherpa_onnx.OfflineTtsModelConfig(
            vits=sherpa_onnx.OfflineTtsVitsModelConfig(**vits_kwargs),
            num_threads=num_threads,
            provider="cpu",
            debug=False,
        )

    cfg = sherpa_onnx.OfflineTtsConfig(
        model=model_cfg,
        rule_fsts=model_info.get("rule_fsts", ""),
        max_num_sentences=1,
    )
    if not cfg.validate():
        raise RuntimeError("Invalid sherpa-onnx OfflineTtsConfig")
    return sherpa_onnx.OfflineTts(cfg)


def main():
    model_dir = os.environ.get("FOLIOPRISM_LOCAL_TTS_MODEL_DIR", "").strip()
    if len(sys.argv) > 1 and sys.argv[1].strip():
        model_dir = sys.argv[1].strip()
    model_info = _find_model_files(model_dir)
    if not model_info:
        print(f"Local TTS model files incomplete in: {model_dir}", file=sys.stderr, flush=True)
        sys.exit(2)

    try:
        import sherpa_onnx
    except Exception as exc:
        print(f"Failed to import sherpa_onnx: {exc}", file=sys.stderr, flush=True)
        sys.exit(3)

    threads = max(1, min(4, (os.cpu_count() or 2) // 2))
    tts = _build_tts(sherpa_onnx, model_info, threads)
    _emit({"type": "ready", "kind": model_info["kind"], "sampleRate": getattr(tts, "sample_rate", 16000)})

    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            cmd = json.loads(line)
        except Exception:
            continue
        typ = cmd.get("type")
        jid = cmd.get("id")
        if typ == "ping":
            _emit({"type": "pong", "id": jid})
            continue
        if typ == "shutdown":
            break
        if typ != "synth":
            continue
        text = str(cmd.get("text", "") or "").strip()
        if not text:
            _emit({"type": "error", "id": jid, "error": "没有要朗读的文字"})
            continue
        try:
            speed = float(cmd.get("speed", 1.0))
        except Exception:
            speed = 1.0
        speed = max(0.5, min(2.0, speed))
        try:
            sid = int(cmd.get("sid", 0))
        except Exception:
            sid = 0
        try:
            audio = tts.generate(text, sid=sid, speed=speed)
            samples = getattr(audio, "samples", None)
            sr = getattr(audio, "sample_rate", 0) or getattr(tts, "sample_rate", 16000)
            if not samples:
                _emit({"type": "error", "id": jid, "error": "本地离线语音没有生成音频"})
                continue
            wav_bytes = _samples_to_wav_bytes(samples, sr)
            _emit({
                "type": "chunk",
                "id": jid,
                "data": base64.b64encode(wav_bytes).decode("ascii"),
            })
            _emit({"type": "end", "id": jid})
        except Exception as exc:
            _emit({"type": "error", "id": jid, "error": str(exc)})


if __name__ == "__main__":
    main()
