# 04 - 导入 SQLite + 检索（跨账号聚合）

目标：把多个账号导出的 JSON/CSV 全部导入一个 SQLite 数据库，方便你统一检索标题并打开分享链接。

## 1. 初始化数据库

在本项目根目录执行：

```bash
python3 scripts/gemini_links_db.py init --db data/gemini_links.sqlite3
```

会创建：`data/gemini_links.sqlite3`

## 2. 导入导出的 JSON/CSV

```bash
python3 scripts/gemini_links_db.py import --db data/gemini_links.sqlite3 --file /path/to/gemini-public-links.xxx.json
```

同一个数据库可以重复导入多个账号的文件（脚本按 `url` 去重/更新）。

## 3. 搜索标题并取回 URL

```bash
python3 scripts/gemini_links_db.py search --db data/gemini_links.sqlite3 --q "NuScenes"
```

可选：只搜某个账号（account label）：

```bash
python3 scripts/gemini_links_db.py search --db data/gemini_links.sqlite3 --q "NuScenes" --account "your@email.com"
```

## 4. 查看数据库里有哪些账号

```bash
python3 scripts/gemini_links_db.py accounts --db data/gemini_links.sqlite3
```

