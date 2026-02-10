#!/usr/bin/env python3
# 用途：把 0ys-files/temp/密钥.md 里收集的各家 API Key/Token，整理成项目可用的 secrets/ai.secrets.local.json。
# 注意：本脚本不会打印/泄露密钥，仅输出“发现了多少条/写入哪个文件”等统计信息。

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any


REPO_ROOT = Path(__file__).resolve().parents[2]
KEYS_MD = REPO_ROOT / "0ys-files" / "temp" / "密钥.md"
OUT_JSON = REPO_ROOT / "secrets" / "ai.secrets.local.json"


def _uniq_keep_order(items: list[str]) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for x in items:
        t = (x or "").strip()
        if not t:
            continue
        if t in seen:
            continue
        seen.add(t)
        out.append(t)
    return out


def _ensure_dict(o: dict[str, Any], k: str) -> dict[str, Any]:
    v = o.get(k)
    if isinstance(v, dict):
        return v
    v = {}
    o[k] = v
    return v


def _ensure_list(o: dict[str, Any], k: str) -> list[Any]:
    v = o.get(k)
    if isinstance(v, list):
        return v
    v = []
    o[k] = v
    return v


def _load_existing() -> dict[str, Any]:
    if OUT_JSON.is_file():
        try:
            return json.loads(OUT_JSON.read_text(encoding="utf-8"))
        except Exception:
            # If file is corrupted, fall back to an empty structure.
            return {}
    return {}


def _default_structure() -> dict[str, Any]:
    # Keep it aligned with secrets/ai.secrets.example.json & Rust loader.
    return {
        "bigmodel": {
            "apiKeys": [],
            "baseUrl": "https://open.bigmodel.cn/api/paas/v4",
            "chatModel": "glm-4.7-flash",
        },
        "gemini": {
            "apiKeys": [],
            "baseUrl": "https://generativelanguage.googleapis.com/v1beta",
            "chatModel": "gemini-2.0-flash",
        },
        "cloudflareWorkersAi": {
            "apiTokens": [],
            "accountId": "",
            "baseUrl": "https://api.cloudflare.com/client/v4",
            "chatModel": "@cf/meta/llama-3.1-8b-instruct",
        },
        "baiduWenxin": {
            "apiKey": "",
            "secretKey": "",
            "baseUrl": "https://aip.baidubce.com",
            "chatModel": "ERNIE-Lite-8K-0308",
        },
        "tencentHunyuan": {
            "appId": "",
            "secretId": "",
            "secretKey": "",
            "baseUrl": "https://hunyuan.tencentcloudapi.com",
            "chatModel": "hunyuan-standard",
        },
        "openaiCompat": [],
    }


def _merge_defaults(dst: dict[str, Any], defaults: dict[str, Any]) -> dict[str, Any]:
    # Shallow merge: keep user's existing values; fill missing keys from defaults.
    for k, v in defaults.items():
        if k not in dst:
            dst[k] = v
            continue
        if isinstance(v, dict) and isinstance(dst.get(k), dict):
            for kk, vv in v.items():
                if kk not in dst[k]:
                    dst[k][kk] = vv
    return dst


def _extract_from_md(md: str) -> dict[str, Any]:
    # Do NOT return raw matches in logs; this function only returns values for writing secrets file.
    out: dict[str, Any] = {}

    bigmodel_keys = _uniq_keep_order(re.findall(r"\b[0-9a-fA-F]{32}\.[0-9A-Za-z_-]{8,}\b", md))
    gemini_keys = _uniq_keep_order(re.findall(r"AIza[0-9A-Za-z\-_]{20,}", md))

    cf_account_ids = _uniq_keep_order(re.findall(r"/accounts/([0-9a-fA-F]{32})/", md))
    cf_bearer = _uniq_keep_order(re.findall(r"Authorization:\s*Bearer\s+([0-9A-Za-z\-_]{20,})", md))

    # Cloudflare token sometimes appears as a standalone line under "Account API tokens".
    if not cf_bearer:
        lines = [ln.strip() for ln in md.splitlines()]
        in_section = False
        for ln in lines:
            if not ln:
                if in_section:
                    break
                continue
            if "account api tokens" in ln.lower():
                in_section = True
                continue
            if not in_section:
                continue
            if ln.startswith("http://") or ln.startswith("https://") or ln.startswith("curl "):
                continue
            if 20 <= len(ln) <= 120 and re.fullmatch(r"[0-9A-Za-z\-_]+", ln or ""):
                cf_bearer.append(ln)
                break

    qianfan = _uniq_keep_order(re.findall(r"\bbce-v3/[0-9A-Za-z\-_]+/[0-9A-Za-z\-_]+\b", md))

    # Volcengine Ark token is often shown as a UUID line in the user's md file.
    volc_uuid = _uniq_keep_order(
        re.findall(
            r"(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b",
            md,
        )
    )

    sid = _uniq_keep_order(re.findall(r"(?mi)^\s*SecretId\s*[:=]\s*([0-9A-Za-z\-_]+)\s*$", md))
    sk = _uniq_keep_order(re.findall(r"(?mi)^\s*SecretKey\s*[:=]\s*([0-9A-Za-z\-_]+)\s*$", md))

    out["bigmodel_keys"] = bigmodel_keys
    out["gemini_keys"] = gemini_keys
    out["cloudflare_account_ids"] = cf_account_ids
    out["cloudflare_tokens"] = cf_bearer
    out["qianfan_tokens"] = qianfan
    out["volc_uuids"] = volc_uuid
    out["tencent_secret_ids"] = sid
    out["tencent_secret_keys"] = sk

    return out


def _upsert_openai_compat(sec: dict[str, Any], item: dict[str, Any]) -> None:
    arr = _ensure_list(sec, "openaiCompat")
    pid = (item.get("id") or "").strip()
    if not pid:
        return
    for i, it in enumerate(arr):
        if isinstance(it, dict) and (it.get("id") or "").strip() == pid:
            # merge/update
            merged = dict(it)
            merged.update({k: v for k, v in item.items() if v is not None})
            arr[i] = merged
            return
    arr.append(item)


def main() -> int:
    if not KEYS_MD.is_file():
        print(f"未找到：{KEYS_MD}")
        return 2

    md = KEYS_MD.read_text(encoding="utf-8", errors="ignore")
    found = _extract_from_md(md)

    sec = _load_existing()
    sec = _merge_defaults(sec, _default_structure())

    # BigModel / Gemini
    bm = _ensure_dict(sec, "bigmodel")
    bm_keys = bm.get("apiKeys")
    if not isinstance(bm_keys, list):
        bm_keys = []
    bm["apiKeys"] = _uniq_keep_order([*bm_keys, *found["bigmodel_keys"]])
    if not bm.get("apiKey") and bm["apiKeys"]:
        bm["apiKey"] = bm["apiKeys"][0]

    gm = _ensure_dict(sec, "gemini")
    gm_keys = gm.get("apiKeys")
    if not isinstance(gm_keys, list):
        gm_keys = []
    gm["apiKeys"] = _uniq_keep_order([*gm_keys, *found["gemini_keys"]])
    if not gm.get("apiKey") and gm["apiKeys"]:
        gm["apiKey"] = gm["apiKeys"][0]

    # Cloudflare Workers AI
    cf = _ensure_dict(sec, "cloudflareWorkersAi")
    cf_tokens = cf.get("apiTokens")
    if not isinstance(cf_tokens, list):
        cf_tokens = []
    cf["apiTokens"] = _uniq_keep_order([*cf_tokens, *found["cloudflare_tokens"]])
    if not cf.get("apiToken") and cf["apiTokens"]:
        cf["apiToken"] = cf["apiTokens"][0]
    if not cf.get("accountId") and found["cloudflare_account_ids"]:
        cf["accountId"] = found["cloudflare_account_ids"][0]

    # Tencent Hunyuan (TC3 signature)
    tx = _ensure_dict(sec, "tencentHunyuan")
    if not tx.get("secretId") and found["tencent_secret_ids"]:
        tx["secretId"] = found["tencent_secret_ids"][0]
    if not tx.get("secretKey") and found["tencent_secret_keys"]:
        tx["secretKey"] = found["tencent_secret_keys"][0]

    # OpenAI-compatible extras
    if found["qianfan_tokens"]:
        _upsert_openai_compat(
            sec,
            {
                "id": "baidu_qianfan",
                "name": "百度千帆（OpenAI 兼容）",
                "apiKey": found["qianfan_tokens"][0],
                "baseUrl": "https://qianfan.baidubce.com/v2",
                "chatModel": "ernie-3.5-8k",
            },
        )

    if found["volc_uuids"]:
        _upsert_openai_compat(
            sec,
            {
                "id": "volc_ark",
                "name": "火山引擎 Ark（Doubao）",
                "apiKey": found["volc_uuids"][0],
                "baseUrl": "https://ark.cn-beijing.volces.com/api/v3",
                # 说明：火山 Ark 通常需要“开通模型”或“创建 Endpoint(ep-xxxx)”后才能用；这里给一个常见默认值。
                "chatModel": "doubao-seed-1-6-250615",
            },
        )

    OUT_JSON.parent.mkdir(parents=True, exist_ok=True)
    OUT_JSON.write_text(json.dumps(sec, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    # Print summary (no secrets).
    print("已写入：", str(OUT_JSON))
    print(
        "发现：bigmodel=%d gemini=%d cloudflare(token=%d,accountId=%d) qianfan=%d volc=%d tencent(secretId=%d,secretKey=%d)"
        % (
            len(found["bigmodel_keys"]),
            len(found["gemini_keys"]),
            len(found["cloudflare_tokens"]),
            len(found["cloudflare_account_ids"]),
            len(found["qianfan_tokens"]),
            len(found["volc_uuids"]),
            len(found["tencent_secret_ids"]),
            len(found["tencent_secret_keys"]),
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

