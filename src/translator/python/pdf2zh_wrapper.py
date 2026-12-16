import re, sys, threading, time
from urllib.parse import urlsplit
try: import requests
except Exception: requests = None

_IMPORT_ERR, _pt, _pdf2zh_main, _BING_TAGGED_ERR = None, None, None, False
try:
    import pdf2zh.translator as _pt
    from pdf2zh.pdf2zh import main as _pdf2zh_main
except Exception as _e:
    _IMPORT_ERR = _e

_PH_RE = re.compile(r"\{\s*v\d[\d\s]*\}")
_SENT_RE = re.compile(r"(?:[.!?。！？؟۔।॥]\s|[.!?。！？؟۔।॥]$|\n)")
_err = lambda tag, msg: print(f"[FolioPrism][{tag}] {msg}", file=sys.stderr, flush=True)

def _fp_split_chunks(text, max_len=900):
    if not text or len(text) <= max_len: return [text] if text else []
    parts, rest = [], text
    while len(rest) > max_len:
        spans = [(m.start(), m.end()) for m in _PH_RE.finditer(rest[: max_len + 32])]
        in_ph = lambda p: any(a < p < b for a, b in spans)
        win, cut = rest[:max_len], -1
        for m in _SENT_RE.finditer(win):
            if not in_ph(m.end()): cut = m.end()
        if cut <= 0:
            sp = win.rfind(" ")
            while sp > 0 and in_ph(sp): sp = win.rfind(" ", 0, sp)
            cut = sp + 1 if sp > 0 else max_len
        for a, b in spans:
            if a < cut < b: cut = a if a > 0 else b; break
        cut = cut or max_len
        parts.append(rest[:cut]); rest = rest[cut:]
    return parts + ([rest] if rest else [])

def _patch_bing():
    if _pt is None or requests is None: raise RuntimeError("pdf2zh.translator or requests unavailable")
    cls = getattr(_pt, "BingTranslator", None)
    orig_init, orig_do = getattr(cls, "__init__", None), getattr(cls, "do_translate", None)
    if cls is None or not callable(orig_init) or not callable(orig_do): raise RuntimeError("BingTranslator API incompatible")
    def patched_init(self, lang_in, lang_out, model, ignore_cache=False, **kwargs):
        orig_init(self, lang_in, lang_out, model, ignore_cache=ignore_cache, **kwargs)
        self._fp_lock, self._fp_local, self._fp_auth = threading.Lock(), threading.local(), None
        if callable(getattr(self, "add_cache_impact_parameters", None)): self.add_cache_impact_parameters("fp_chunk", 1)
        else: _err("wrapper-patch-skipped", "BingTranslator missing add_cache_impact_parameters")
    def _fp_session(self):
        return getattr(self._fp_local, "session", None) or setattr(self._fp_local, "session", requests.Session()) or self._fp_local.session
    def _fp_get_auth(self, force=False):
        with self._fp_lock:
            now = time.monotonic()
            if not force and self._fp_auth and now < self._fp_auth["exp"]: return self._fp_auth
            endpoint, headers = getattr(self, "endpoint", None), getattr(self, "headers", None)
            if not endpoint or headers is None: raise RuntimeError("BingTranslator missing endpoint/headers")
            try:
                sess = _fp_session(self)
                r = sess.get(endpoint, headers=headers, timeout=30); r.raise_for_status()
                sp = urlsplit(r.url)
                ig = re.findall(r'"ig":"(.*?)"', r.text) or re.findall(r'IG:"(.*?)"', r.text)
                iid = re.findall(r'data-iid="(translator\.\d+)"', r.text) or re.findall(r'data-iid="(.*?)"', r.text)
                kt = re.findall(r'params_AbusePreventionHelper\s*=\s*\[(.*?),"(.*?)",', r.text)
                if not (ig and iid and kt): raise RuntimeError("Bing auth parse failed")
                self._fp_auth = {"origin": f"{sp.scheme}://{sp.netloc}", "ig": ig[0], "iid": iid[-1], "key": kt[0][0], "token": kt[0][1], "cookies": sess.cookies.get_dict(), "exp": now + 300.0}
                return self._fp_auth
            except Exception as exc:
                global _BING_TAGGED_ERR; _BING_TAGGED_ERR = True
                _err("bing-auth-failed", exc)
                raise RuntimeError(f"[FolioPrism][bing-auth-failed] {exc}") from exc
    def _fp_translate_once(self, chunk, force=False):
        auth, sess = _fp_get_auth(self, force=force), _fp_session(self)
        if auth["cookies"]: sess.cookies.update(auth["cookies"])
        hdrs = {**self.headers, "Referer": auth["origin"] + "/translator", "Origin": auth["origin"]}
        r = sess.post(f'{auth["origin"]}/ttranslatev3?isVertical=1&IG={auth["ig"]}&IID={auth["iid"]}',
            data={"fromLang": self.lang_in, "to": self.lang_out, "text": chunk, "token": auth["token"], "key": auth["key"]}, headers=hdrs, timeout=30)
        r.raise_for_status()
        tr = r.json()[0]["translations"][0]["text"]
        if not tr: raise RuntimeError("Bing returned empty translation")
        return tr
    def patched_do_translate(self, text):
        if any(getattr(self, a, None) is None for a in ("endpoint", "headers", "lang_in", "lang_out")):
            _err("wrapper-patch-skipped", "BingTranslator missing expected attributes, falling back to original do_translate")
            return orig_do(self, text)
        out = []
        for chunk in _fp_split_chunks(text, 900):
            if not chunk.strip(): out.append(chunk); continue
            tr, last_err = "", None
            for attempt in range(2):
                try: tr = _fp_translate_once(self, chunk, force=(attempt > 0)); break
                except Exception as exc: last_err = exc
            if not tr:
                global _BING_TAGGED_ERR; _BING_TAGGED_ERR = True
                msg = str(last_err or "Bing translation failed")
                if "[FolioPrism][bing-auth-failed]" not in msg: _err("bing-translate-failed", msg)
                raise last_err or RuntimeError(f"[FolioPrism][bing-translate-failed] {msg}")
            out.append(tr)
        return ("" if str(getattr(self, "lang_out", "") or "").lower().startswith(("zh", "ja", "ko")) else " ").join(out)
    cls.__init__, cls.do_translate = patched_init, patched_do_translate

if __name__ == "__main__":
    if _IMPORT_ERR is not None or not callable(_pdf2zh_main):
        _err("wrapper-failed", f"import error: {_IMPORT_ERR or 'main not callable'}"); sys.exit(1)
    try: _patch_bing()
    except Exception as exc: _err("wrapper-patch-skipped", exc)
    sys.argv = ["pdf2zh"] + sys.argv[1:]
    try: sys.exit(_pdf2zh_main())
    except SystemExit: raise
    except Exception as exc:
        msg = str(exc)
        if not _BING_TAGGED_ERR and "[FolioPrism][bing-auth-failed]" not in msg and "[FolioPrism][bing-translate-failed]" not in msg: _err("wrapper-failed", msg)
        sys.exit(1)
