"""网页端适配层：把浏览器的输入转成 modules 能处理的本地路径，再把结果打包回 JSON。

设计原则：
- 不改动 modules/ 里任何一行业务逻辑
- 所有中间文件都落在 Pyodide 的虚拟文件系统 /work 下，不接触用户真实磁盘
"""
from __future__ import annotations

import base64
import json
import os
import shutil
from pathlib import Path

WORK = Path(os.environ.get("SUB_WORK_DIR", "/work"))


def _reset_work() -> Path:
    if WORK.exists():
        shutil.rmtree(WORK)
    inp = WORK / "input"
    inp.mkdir(parents=True, exist_ok=True)
    return inp


def _unique_path(folder: Path, name: str) -> Path:
    """只取文件名部分，重名时自动加序号，避免覆盖。"""
    safe = Path(name).name or "subtitle.srt"
    p = folder / safe
    if not p.exists():
        return p
    stem, suffix = p.stem, p.suffix
    i = 2
    while True:
        candidate = folder / f"{stem}_{i}{suffix}"
        if not candidate.exists():
            return candidate
        i += 1


def _b64decode(data: str) -> bytes:
    if not data:
        return b""
    return base64.b64decode(data)


def repair_batch(payload_json: str, on_progress=None) -> str:
    """批量修复 SRT。返回 JSON 字符串。on_progress(idx, total) 用于网页显示进度。"""
    from modules.srt_repair import repair_srt
    from modules.report_writer import write_summary_report

    payload = json.loads(payload_json)
    files = payload.get("files") or []
    target_language = payload.get("lang") or "简体中文"

    inp = _reset_work()
    logs: list[str] = []
    out_files: list[dict] = []
    reports = []
    ok_count = 0

    logs.append(f"目标语言：{target_language}")
    logs.append(f"共 {len(files)} 个文件")

    for idx, item in enumerate(files, 1):
        if on_progress is not None:
            try:
                on_progress(idx, len(files))
            except Exception:
                pass
        name = item.get("name") or f"file_{idx}.srt"
        try:
            src = _unique_path(inp, name)
            src.write_bytes(_b64decode(item.get("b64", "")))
        except Exception as exc:
            logs.append(f"❌ {name} 写入失败：{exc}")
            out_files.append({"name": name, "ok": False, "error": str(exc)})
            continue

        try:
            rep = repair_srt(src, target_language)
        except Exception as exc:
            logs.append(f"❌ {src.name} 修复出错：{exc}")
            out_files.append({"name": name, "ok": False, "error": str(exc)})
            continue

        reports.append(rep)

        if rep.encoding_failed:
            logs.append(f"⚠ {src.name} 编码无法识别，已跳过")
            out_files.append({
                "name": src.name,
                "ok": False,
                "error": "编码识别失败",
                "encoding": rep.original_encoding,
            })
            continue

        ok_count += 1
        out_b64 = ""
        # 修复只改内容不改名，下载后文件名与原文件完全一致
        out_name = src.name
        try:
            if rep.result_path and rep.result_path.exists():
                out_b64 = base64.b64encode(rep.result_path.read_bytes()).decode("ascii")
        except Exception as exc:
            logs.append(f"⚠ {src.name} 读取结果失败：{exc}")

        warnings = list(rep.warnings or [])
        logs.append(
            f"✔ {src.name} → {rep.cue_count} 条字幕，引擎 {rep.engine or '文本'}"
            + (f"，{len(warnings)} 条提醒" if warnings else "")
        )
        out_files.append({
            "name": out_name,
            "ok": True,
            "source": src.name,
            "cue_count": rep.cue_count,
            "encoding": rep.original_encoding,
            "engine": rep.engine,
            "adjust": rep.timestamp_adjustment_count,
            "trimmed": rep.trimmed_line_count,
            "wrong_language": bool(rep.file_wrong_language),
            "warnings": warnings,
            "b64": out_b64,
        })

    # 报告用的统计：有问题的文件数、问题条目总数
    problem_files = 0
    issue_total = 0
    for r in reports:
        lang_n = len(getattr(r, "language_issues", []) or [])
        fmt_n = len(getattr(r, "format_issues", []) or [])
        wrong = bool(getattr(r, "file_wrong_language", False))
        empty = getattr(r, "cue_count", 0) == 0
        failed = bool(getattr(r, "encoding_failed", False))
        if lang_n or fmt_n or wrong or empty or failed:
            problem_files += 1
        issue_total += lang_n + fmt_n

    report_html = ""
    try:
        report_path = write_summary_report(reports)
        if report_path and Path(report_path).exists():
            report_html = Path(report_path).read_text(encoding="utf-8")
            logs.append("已生成语言检测报告")
    except Exception as exc:
        logs.append(f"⚠ 报告生成失败：{exc}")

    return json.dumps({
        "ok": True,
        "logs": logs,
        "total": len(files),
        "success": ok_count,
        "files": out_files,
        "report_html": report_html,
        "report_stats": {
            "problem_files": problem_files,
            "issue_total": issue_total,
        },
    }, ensure_ascii=False)


def _cue_index_at_file_line(raw_text: str, line_no: int, subs) -> int:
    """按字幕文件里的行号找到对应的字幕条目，避免同一句话多次出现时总是定位到第一条。

    line_no 是术语扫描时命中的那一行（1 起算，通常是字幕文本行）。先找出它所在的
    字幕块，再拿块里的时间码去和 pysubs2 的事件对齐。
    """
    import re

    lines = raw_text.splitlines()
    if not lines or line_no <= 0 or line_no > len(lines):
        return -1
    pos = line_no - 1
    start = pos
    while start > 0 and lines[start - 1].strip():
        start -= 1
    end = pos
    while end < len(lines) - 1 and lines[end + 1].strip():
        end += 1
    time_line = ""
    for line in lines[start:end + 1]:
        if "-->" in line:
            time_line = line.strip()
            break
    m = re.match(r"(\d+):(\d+):(\d+)[,.](\d+)\s*-->", time_line)
    if not m:
        return -1
    h, mi, s, frac = m.groups()
    start_ms = ((int(h) * 60 + int(mi)) * 60 + int(s)) * 1000 + int(frac)
    for i, ev in enumerate(subs):
        try:
            if abs(int(ev.start) - start_ms) <= 5:
                return i
        except Exception:
            continue
    return -1


def localize_context(payload_json: str) -> str:
    """返回某条匹配的上下文（上下各 3 条字幕），对齐桌面版的语境查看。"""
    import pysubs2

    payload = json.loads(payload_json)
    name = payload.get("file")
    try:
        line_no = int(payload.get("line") or 0)
    except Exception:
        line_no = 0
    text = payload.get("text") or ""

    paths = _LOC_STATE.get("paths") or {}
    path = paths.get(name)
    if not path or not path.exists():
        return json.dumps({"ok": False, "error": "找不到对应字幕文件"}, ensure_ascii=False)

    try:
        subs = pysubs2.load(str(path), encoding="utf-8-sig")
    except Exception as exc:
        return json.dumps({"ok": False, "error": f"读取失败：{exc}"}, ensure_ascii=False)

    try:
        raw_text = path.read_text(encoding="utf-8-sig")
    except Exception:
        raw_text = path.read_text(encoding="utf-8", errors="replace")

    # 1) 优先按行号定位：同一句台词（如「晚凝姐」）在集里出现多次时，各自看自己的上下文
    idx = _cue_index_at_file_line(raw_text, line_no, subs)
    # 2) 行号对不上时，按文本找离该行最近的一条
    if idx == -1:
        target_clean = text.strip()
        hits = [
            i for i, ev in enumerate(subs)
            if ev.text.replace("\\N", " ").strip() == target_clean
        ]
        if hits:
            idx = min(hits, key=lambda i: abs(i + 1 - line_no))
    if idx == -1:
        idx = max(0, min(line_no - 1, len(subs) - 1))

    start = max(0, idx - 3)
    end = min(len(subs) - 1, idx + 3)

    cues = []
    for i in range(start, end + 1):
        ev = subs[i]
        try:
            ms = int(ev.start)
            t = f"{ms // 3600000:02d}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d},{ms % 1000:03d}"
        except Exception:
            t = str(getattr(ev, "start", ""))
        cues.append({
            "num": getattr(ev, "number", i + 1),
            "time": t,
            "text": ev.text.replace("\\N", " "),
            "target": i == idx,
        })

    return json.dumps({
        "ok": True,
        "file": name,
        "line": line_no,
        "cues": cues,
    }, ensure_ascii=False)


def probe() -> str:
    """返回运行环境信息，供界面显示。"""
    import sys
    info = {"python": sys.version.split()[0], "pysubs2": None, "openpyxl": None}
    try:
        import pysubs2
        info["pysubs2"] = getattr(pysubs2, "__version__", "已安装")
    except Exception:
        pass
    try:
        import openpyxl
        info["openpyxl"] = openpyxl.__version__
    except Exception:
        pass
    return json.dumps(info, ensure_ascii=False)


# ============================================================
# 术语替换
# ============================================================

_LOC_STATE: dict = {}


class _SyncFuture:
    def __init__(self, value=None, error=None):
        self._value = value
        self._error = error

    def result(self):
        if self._error:
            raise self._error
        return self._value


class _SyncExecutor:
    """Pyodide 里没有真线程，用同步执行替代线程池，接口保持一致。"""

    def __init__(self, *args, **kwargs):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def submit(self, fn, *args, **kwargs):
        try:
            return _SyncFuture(value=fn(*args, **kwargs))
        except Exception as exc:
            return _SyncFuture(error=exc)


def _patch_threads() -> None:
    """把 term_matcher 里的线程池换掉（不改动 modules 源码）。"""
    import modules.term_matcher as tm
    tm.ThreadPoolExecutor = _SyncExecutor
    tm.as_completed = lambda futures: list(futures)


def localize_scan(payload_json: str) -> str:
    """读取术语清单 + 扫描字幕，返回匹配分组。"""
    from modules.excel_loader import ExcelLoader
    from modules.term_matcher import TermMatcher

    _patch_threads()

    payload = json.loads(payload_json)
    excel_name = payload.get("excel_name") or "terms.xlsx"
    excel_b64 = payload.get("excel_b64") or ""
    files = payload.get("files") or []

    if not excel_b64:
        return json.dumps({"ok": False, "error": "没有收到术语清单"}, ensure_ascii=False)
    if not files:
        return json.dumps({"ok": False, "error": "没有收到字幕文件"}, ensure_ascii=False)

    inp = _reset_work()
    subs_dir = inp / "subs"
    subs_dir.mkdir(parents=True, exist_ok=True)

    xlsx = inp / (Path(excel_name).name or "terms.xlsx")
    xlsx.write_bytes(_b64decode(excel_b64))

    paths = []
    for idx, item in enumerate(files, 1):
        name = item.get("name") or f"file_{idx}.srt"
        p = _unique_path(subs_dir, name)
        p.write_bytes(_b64decode(item.get("b64", "")))
        paths.append(p)

    try:
        rules = ExcelLoader(xlsx).load()
    except Exception as exc:
        return json.dumps({"ok": False, "error": f"读取清单失败：{exc}"}, ensure_ascii=False)

    try:
        matcher = TermMatcher(rules, paths)
        groups = matcher.scan_all()
    except Exception as exc:
        return json.dumps({"ok": False, "error": f"扫描失败：{exc}"}, ensure_ascii=False)

    out_groups = []
    total = 0
    for g in groups:
        if not g.matches:
            continue
        items = []
        for m in g.matches:
            items.append({
                "key": f"{m.file_path.name}|{m.line_number}|{m.matched_text}",
                "file": m.file_path.name,
                "line": m.line_number,
                "text": m.line_text,
                "matched": m.matched_text,
            })
        total += len(items)
        out_groups.append({
            "source": g.rule.source,
            "target": g.rule.target,
            "count": len(items),
            "matches": items,
        })

    _LOC_STATE.clear()
    _LOC_STATE.update({"paths": {p.name: p for p in paths}})

    # 巡检一：清单里同一条术语出现多个不同译文
    from collections import defaultdict

    by_source: dict[str, list[str]] = defaultdict(list)
    for r in rules:
        if r.target not in by_source[r.source]:
            by_source[r.source].append(r.target)
    conflicts = [
        {"source": src, "targets": tgts}
        for src, tgts in by_source.items()
        if len(tgts) > 1
    ]
    conflicts.sort(key=lambda x: -len(x["targets"]))

    # 巡检二：清单里有，但全剧一次都没出现
    seen_sources = {g["source"] for g in out_groups}
    unused = sorted({r.source for r in rules if r.source not in seen_sources})

    return json.dumps({
        "ok": True,
        "rule_count": len(rules),
        "file_count": len(paths),
        "match_count": total,
        "groups": out_groups,
        "audit": {
            "conflicts": conflicts,
            "unused": unused,
        },
    }, ensure_ascii=False)


def localize_apply(payload_json: str) -> str:
    """按勾选结果批量替换，返回每个文件的输出内容。"""
    import re

    payload = json.loads(payload_json)
    decisions = payload.get("decisions") or []

    paths = _LOC_STATE.get("paths") or {}
    if not paths:
        return json.dumps({"ok": False, "error": "扫描数据已失效，请重新扫描"}, ensure_ascii=False)

    per_file: dict[str, list[tuple[int, str, str]]] = {}
    for d in decisions:
        if not d.get("selected"):
            continue
        fname = d.get("file")
        target = (d.get("target") or "").strip()
        matched = d.get("matched") or ""
        try:
            line_no = int(d.get("line") or 0)
        except Exception:
            line_no = 0
        if not fname or not target or not matched or line_no <= 0:
            continue
        per_file.setdefault(fname, []).append((line_no, matched, target))

    outputs = []
    residual: list[dict] = []
    for name, path in paths.items():
        try:
            content = path.read_text(encoding="utf-8-sig", errors="replace")
        except Exception:
            content = path.read_text(encoding="utf-8", errors="replace")

        lines = content.split("\n")
        by_line: dict[int, list[tuple[str, str]]] = {}
        for line_no, source, target in per_file.get(name, []):
            by_line.setdefault(line_no - 1, []).append((source, target))
        for k in by_line:
            by_line[k].sort(key=lambda x: len(x[0]), reverse=True)

        new_lines = []
        for idx, line in enumerate(lines):
            if idx in by_line:
                new_line = line
                for source, target in by_line[idx]:
                    pattern = (
                        rf"(?<![A-Za-z]){re.escape(source)}(?![A-Za-z])"
                        if re.fullmatch(r"[A-Za-z\s]+", source)
                        else re.escape(source)
                    )
                    new_line = re.sub(pattern, target, new_line, flags=re.IGNORECASE)
                # 巡检三：这一行本该换掉，换完还留着原词说明漏了
                for source, target in by_line[idx]:
                    if source and source in target:
                        continue  # 译文本身就含原词，不算残留
                    pattern = (
                        rf"(?<![A-Za-z]){re.escape(source)}(?![A-Za-z])"
                        if re.fullmatch(r"[A-Za-z\s]+", source)
                        else re.escape(source)
                    )
                    if re.search(pattern, new_line, flags=re.IGNORECASE):
                        residual.append({
                            "file": name,
                            "line": idx + 1,
                            "source": source,
                            "text": new_line.strip()[:120],
                        })
                new_lines.append(new_line)
            else:
                new_lines.append(line)

        data = "\n".join(new_lines).encode("utf-8-sig")
        # 只改内容不改名：输出文件名与替换前完全一致
        out_name = path.name
        outputs.append({
            "name": out_name,
            "replaced": len(per_file.get(name, [])),
            "b64": base64.b64encode(data).decode("ascii"),
        })

    # 同一处可能被多条规则命中，按 文件+行+原词 去重
    seen_res = set()
    residual_out = []
    for r in residual:
        key = (r["file"], r["line"], r["source"])
        if key in seen_res:
            continue
        seen_res.add(key)
        residual_out.append(r)
    residual_out.sort(key=lambda x: (x["file"], x["line"]))

    return json.dumps({
        "ok": True,
        "file_count": len(outputs),
        "replaced_total": sum(o["replaced"] for o in outputs),
        "files": outputs,
        "residual": residual_out,
    }, ensure_ascii=False)


# ============================================================
# 一键立项
# ============================================================

PROJECT_LANG_CODE = {
    "中文": "zh", "英语": "en", "日语": "ja", "韩语": "ko",
    "西语": "es", "泰语": "th", "德语": "de", "法语": "fr",
}

PROJECT_LANG_SHORT = {
    "中文": "中", "英语": "英", "日语": "日", "韩语": "韩",
    "西语": "西", "泰语": "泰", "德语": "德", "法语": "法",
}


def project_spec(payload_json: str) -> str:
    """返回标准目录结构 + 带表头的本地化清单.xlsx（base64）。

    目录结构与桌面版 pages/project_page.py 的 structure 完全一致，
    真正的建目录动作交给浏览器（文件系统 API 或 ZIP 打包）。
    """
    import io

    payload = json.loads(payload_json)
    name = (payload.get("name") or "").strip()
    src = payload.get("src") or "中文"
    dst = payload.get("dst") or "英语"

    if not name:
        return json.dumps({"ok": False, "error": "请填写 ID 剧名"}, ensure_ascii=False)
    if src not in PROJECT_LANG_CODE or dst not in PROJECT_LANG_CODE:
        return json.dumps({"ok": False, "error": f"不支持的语言组合：{src} → {dst}"}, ensure_ascii=False)

    src_code = PROJECT_LANG_CODE[src]
    dst_code = PROJECT_LANG_CODE[dst]
    src_short = PROJECT_LANG_SHORT[src]
    dst_short = PROJECT_LANG_SHORT[dst]

    structure = {
        "净版视频": [f"带{dst}旁白", "仅抹除字幕"],
        f"{dst}旁白": [],
        f"{dst}压制视频": [],
        "原剧": [],
        f"{src_short}{dst_short}字幕": [
            f"{dst_code}修改",
            f"{dst_code}原版",
            f"{src_code}修改",
            f"{src_code}原版",
            "替换",
        ],
    }

    tree = [{"name": main, "children": list(subs)} for main, subs in structure.items()]

    excel_b64 = ""
    excel_error = ""
    try:
        from openpyxl import Workbook

        wb = Workbook()
        ws = wb.active
        ws.title = "术语清单"
        ws.append(["Gender", "Source", "Target", "Intro", "Profile"])
        buf = io.BytesIO()
        wb.save(buf)
        excel_b64 = base64.b64encode(buf.getvalue()).decode("ascii")
    except Exception as exc:
        excel_error = str(exc)

    return json.dumps({
        "ok": True,
        "name": name,
        "src": src,
        "dst": dst,
        "tree": tree,
        "excel_name": "本地化清单.xlsx",
        "excel_b64": excel_b64,
        "excel_error": excel_error,
    }, ensure_ascii=False)
