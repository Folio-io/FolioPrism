import array, base64, json, os, queue, struct, sys, threading

try:
    import numpy as _np
except Exception:
    _np = None

_isf, _isd, _j = os.path.isfile, os.path.isdir, os.path.join


def _find_model_files(root):
    if not root or not _isd(root):
        return None
    dirs = [root] + ([_j(root, n) for n in sorted(os.listdir(root)) if _isd(_j(root, n))] if os.access(root, os.R_OK) else [])
    for b in dirs:
        tok = _j(b, "tokens.txt")
        if not _isf(tok):
            continue
        ac = _j(b, "model-steps-3.onnx")
        if not _isf(ac):
            ac = next((_j(b, f) for f in sorted(os.listdir(b)) if f.endswith(".onnx") and "vocos" not in f.lower()), "")
        voc = next((p for p in (_j(b, "vocos-16khz-univ.onnx"), _j(root, "vocos-16khz-univ.onnx"), _j(os.path.dirname(b), "vocos-16khz-univ.onnx")) if _isf(p)), "")
        lex = _j(b, "lexicon.txt")
        fsts = ",".join(_j(b, f) for f in ("phone.fst", "date.fst", "number.fst", "new_heteronym.fst") if _isf(_j(b, f)))
        base = {"tokens": tok, "data_dir": _j(b, "espeak-ng-data") if _isd(_j(b, "espeak-ng-data")) else "", "dict_dir": _j(b, "dict") if _isd(_j(b, "dict")) else "", "rule_fsts": fsts}
        if _isf(ac) and voc and _isf(lex):
            return {"kind": "matcha", "acoustic": ac, "vocoder": voc, "lexicon": lex, **base}
        if _isf(ac):
            return {"kind": "vits", "model": ac, "lexicon": lex if _isf(lex) else "", **base}
    return None


def _to_pcm(samples):
    if _np is not None:
        return (_np.clip(_np.asarray(samples, dtype=_np.float32), -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
    pcm = array.array("h", (32767 if s > 1.0 else -32768 if s < -1.0 else int(s * 32767.0) for s in samples))
    if sys.byteorder != "little":
        pcm.byteswap()
    return pcm.tobytes()


def _wav_hdr(sr, sz):
    riff = 0xFFFFFFFF if sz == 0xFFFFFFFF else (36 + sz) & 0xFFFFFFFF
    return struct.pack("<4sI4s4sIHHIIHH4sI", b"RIFF", riff, b"WAVE", b"fmt ", 16, 1, 1, int(sr), int(sr) * 2, 2, 16, b"data", sz & 0xFFFFFFFF)


def _build_tts(so, info, threads):
    ex = {k: info[k] for k in ("data_dir", "dict_dir") if info[k]}
    if info["kind"] == "matcha":
        m = {"matcha": so.OfflineTtsMatchaModelConfig(acoustic_model=info["acoustic"], vocoder=info["vocoder"], lexicon=info["lexicon"], tokens=info["tokens"], noise_scale=0.667, length_scale=1.0, **ex)}
    else:
        if info["lexicon"]:
            ex["lexicon"] = info["lexicon"]
        m = {"vits": so.OfflineTtsVitsModelConfig(model=info["model"], tokens=info["tokens"], **ex)}
    cfg = so.OfflineTtsConfig(model=so.OfflineTtsModelConfig(**m, num_threads=threads, provider="cpu", debug=False), rule_fsts=info.get("rule_fsts", ""), max_num_sentences=1)
    if not cfg.validate():
        raise RuntimeError("Invalid sherpa-onnx OfflineTtsConfig")
    return so.OfflineTts(cfg)


def main():
    model_dir = (sys.argv[1].strip() if len(sys.argv) > 1 and sys.argv[1].strip() else os.environ.get("FOLIOPRISM_LOCAL_TTS_MODEL_DIR", "").strip())
    info = _find_model_files(model_dir)
    if not info:
        sys.exit(print(f"Local TTS model files incomplete in: {model_dir}", file=sys.stderr, flush=True) or 2)
    try:
        import sherpa_onnx
    except Exception as exc:
        sys.exit(print(f"Failed to import sherpa_onnx: {exc}", file=sys.stderr, flush=True) or 3)

    tts = _build_tts(sherpa_onnx, info, max(1, min(4, (os.cpu_count() or 2) // 2)))
    sr0 = int(getattr(tts, "sample_rate", 16000) or 16000)
    emit_lock, cancel_lock, cancel_events, cmd_q = threading.Lock(), threading.Lock(), {}, queue.Queue()

    def emit(obj):
        with emit_lock:
            sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
            sys.stdout.flush()

    def emit_chunk(jid, data):
        emit({"type": "chunk", "id": jid, "data": base64.b64encode(data).decode("ascii")})

    def read_stdin():
        for raw in sys.stdin:
            try:
                cmd = json.loads(raw)
            except Exception:
                continue
            t, jid = cmd.get("type"), cmd.get("id")
            if t == "ping":
                emit({"type": "pong", "id": jid})
            elif t == "cancel":
                with cancel_lock:
                    cancel_events.setdefault(jid, threading.Event()).set()
            elif t == "shutdown":
                with cancel_lock:
                    [ev.set() for ev in cancel_events.values()]
                break
            elif t == "synth":
                with cancel_lock:
                    cancel_events.setdefault(jid, threading.Event())
                cmd_q.put(cmd)
        cmd_q.put(None)

    emit({"type": "ready", "kind": info["kind"], "sampleRate": sr0})
    threading.Thread(target=read_stdin, daemon=True).start()

    while (cmd := cmd_q.get()) is not None:
        jid = cmd.get("id")
        with cancel_lock:
            ev = cancel_events.get(jid) or threading.Event()
        try:
            if ev.is_set():
                continue
            text = str(cmd.get("text") or "").strip()
            if not text:
                emit({"type": "error", "id": jid, "error": "没有要朗读的文字"})
                continue
            speed = max(0.5, min(2.0, float(cmd.get("speed", 1.0) or 1.0)))
            sid, emitted = int(cmd.get("sid", 0) or 0), [False]

            def on_chunk(samples, progress=0.0):
                if ev.is_set():
                    return 0
                if samples is not None and len(samples) > 0:
                    pcm = _to_pcm(samples)
                    emit_chunk(jid, pcm if emitted[0] else _wav_hdr(sr0, len(pcm) if progress >= 0.999 else 0xFFFFFFFF) + pcm)
                    emitted[0] = True
                return 0 if ev.is_set() else 1

            try:
                audio = tts.generate(text, sid=sid, speed=speed, callback=on_chunk)
            except TypeError:
                if emitted[0]:
                    raise
                audio = tts.generate(text, sid=sid, speed=speed)
            if ev.is_set():
                continue
            if not emitted[0]:
                samples = getattr(audio, "samples", None)
                if samples is None or len(samples) == 0:
                    emit({"type": "error", "id": jid, "error": "本地离线语音没有生成音频"})
                    continue
                pcm = _to_pcm(samples)
                emit_chunk(jid, _wav_hdr(int(getattr(audio, "sample_rate", 0) or sr0), len(pcm)) + pcm)
            emit({"type": "end", "id": jid})
        except Exception as exc:
            if not ev.is_set():
                emit({"type": "error", "id": jid, "error": str(exc)})
        finally:
            with cancel_lock:
                cancel_events.pop(jid, None)


if __name__ == "__main__":
    main()
