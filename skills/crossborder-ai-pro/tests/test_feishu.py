"""离线回归测试。只使用包内工作簿和内存中虚构的两套飞书位置。"""
import copy
import contextlib
import io
import json
from pathlib import Path
import re
import sys
import tempfile
import unittest
from unittest.mock import patch
from xml.etree import ElementTree
import zipfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "配套" / "scripts"))
import feishu as f


def contents():
    result = {}
    with zipfile.ZipFile(f.template()) as book:
        assert not any("externalLink" in name for name in book.namelist())
        titles = ElementTree.fromstring(book.read("xl/workbook.xml")).findall(".//{*}sheet")
        shared = ["".join(line.itertext()) for line in ElementTree.fromstring(book.read("xl/sharedStrings.xml"))]
        for index, sheet in enumerate(titles, 1):
            rows = {}
            page = ElementTree.fromstring(book.read(f"xl/worksheets/sheet{index}.xml"))
            for entry in page.findall(".//{*}c"):
                letter, num = re.fullmatch(r"([A-Z]+)([0-9]+)", entry.get("r")).groups()
                value = entry.findtext("{*}v")
                if entry.get("t") == "s":
                    value = shared[int(value)]
                assert entry.get("t") != "e"
                rows.setdefault(int(num), {})[letter] = {"value": value, "formula": entry.findtext("{*}f")}
            result[sheet.get("name")] = rows
    return result


class Cloud:
    def __init__(self, source):
        self.books = {key: copy.deepcopy(source) for key in ("DemoOne", "DemoTwo")}
        self.writes = []
        self.calls = []
        self.partial = self.block = self.damaged = self.reordered = self.hidden = False
        self.imported = False
        self.rounds = 0

    def __call__(self, op, *args, payload=None, mode="sheets", folder=None):
        self.calls.append(op)
        if op == "POST":
            assert mode == "api" and payload["parent_node"] == "DemoOne"
            assert (Path(folder) / payload["file_name"]).is_file()
            return {"data": {"file_token": "fakePhoto"}}
        params = dict(zip(args[::2], args[1::2]))
        if op == "+workbook-import":
            assert not self.imported and params["--file"] == "./" + f.TEMPLATE.name
            self.imported = True
            return {"token": "DemoTwo", "url": "https://example.feishu.cn/sheets/DemoTwo", "ready": True,
                    "job_status": 0, "timed_out": self.partial}
        key = params["--spreadsheet-token"]
        book = self.books[key]
        mapping = {key + str(n): tab for n, tab in enumerate(book)}
        if op == "+workbook-info":
            return {"title": "测试用表", "sheets": [{"title" if key == "DemoOne" else "sheet_name": tab,
                    "sheet_id": sid, "is_hidden": self.hidden, "resource_type": "sheet"} for sid, tab in mapping.items()]}
        name = mapping[params["--sheet-id"]]
        rows = book[name]
        if op == "+sheet-info":
            return {"hidden_rows": ["4:5"] if self.block else []}
        if op == "+formula-verify":
            assert "--exit-on-error" in args
            return {"status": "success"}
        if op == "+cells-get":
            self.rounds += 1
            area = params["--range"]
            char, count = re.fullmatch(r"A1:([A-Z])(\d+)", area).groups()
            cols = list("ABCDEFGHIJKLMNO"[:ord(char) - 64])
            numbers = list(range(1, int(count) + 1))
            if self.reordered:
                cols.reverse()
                numbers.reverse()
            return {"has_more": self.partial, "ranges": [{"actual_range": area,
                     "col_indices": cols, "row_indices": numbers,
                     "cells": [[rows[n].get(col) for col in cols] for n in numbers]}]}
        assert op == "+cells-set" and "--allow-overwrite=false" in args and params["--writes"] == "-"
        self.writes.append((key, name, payload))
        for block in payload:
            a, n, b, n2 = re.fullmatch(r"([AC])(\d+):([ABE])(\d+)", block["range"]).groups()
            assert n == n2 and int(n) >= (3 if name == f.EU else 2)
            if self.damaged and a == "C":
                continue
            for i, cell in enumerate(block["cells"][0]):
                col = chr(ord(a) + i)
                assert col in "ABCDE" and not f.occupied(rows[int(n)].get(col, {}))
                rows[int(n)][col] = cell
        return {}


class TestFeishu(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.original = contents()

    def setUp(self):
        self.cloud = Cloud(self.original)
        self.items = [("0008", "演练收纳袋")]
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(patch.object(f, "cli", self.cloud))
        self.stack.enter_context(contextlib.redirect_stdout(io.StringIO()))

    def approve(self, key="DemoOne", market="eu", mutate=None, files=None):
        def confirm(prompt):
            if mutate:
                mutate()
            return re.search(r"[a-f0-9]{8}", prompt)[0]
        with patch("builtins.input", side_effect=confirm):
            f.sync(key, market, self.items, interactive=True, files=files)

    def test_template(self):
        f.check("DemoOne")
        f.create()
        self.assertTrue(self.cloud.imported)
        self.assertFalse(self.cloud.writes)
        self.assertEqual(list(self.original), [f.US, f.EU, f.ORDERS, f.GUIDE])
        eu = self.original[f.EU]
        self.assertEqual(eu[2]["D"]["value"], "德国")
        self.assertEqual(float(eu[2]["M"]["value"]), 65)
        self.assertAlmostEqual(float(eu[2]["N"]["value"]), 65 / 156)
        self.assertEqual([n for n, r in eu.items() if n > 1 and f.occupied(r["A"])], [2])

    def test_two_accounts(self):
        self.cloud.reordered = True
        f.sync("DemoOne", "eu", self.items)
        self.assertFalse(self.cloud.writes)
        self.approve()
        self.approve()
        self.approve("DemoTwo", "us")
        self.assertEqual([(k, t, len(p)) for k, t, p in self.cloud.writes],
                         [("DemoOne", f.EU, 8), ("DemoTwo", f.US, 2)])
        eu = self.cloud.books["DemoOne"][f.EU]
        self.assertEqual(eu[2], self.original[f.EU][2])
        self.assertEqual([eu[i]["D"]["value"] for i in range(3, 7)], list(f.MARKETS["eu"][1]))
        self.assertEqual(self.cloud.books["DemoTwo"][f.EU], self.original[f.EU])
        self.assertEqual(self.cloud.books["DemoTwo"][f.US][2]["C"]["value"], "0008")

    def test_preserve_costs_and_notes(self):
        eu = self.cloud.books["DemoOne"][f.EU]
        eu[3]["J"]["value"] = 0
        eu[4]["B"]["note"] = "保留"
        eu[5]["A"]["value"] = self.items[0][1]
        eu[5]["C"]["value"] = self.items[0][0]
        eu[5]["D"]["value"] = "德国"
        self.approve()
        self.assertEqual(eu[6]["D"]["value"], "法国")
        self.assertEqual(eu[7]["D"]["value"], "意大利")
        self.assertEqual(eu[8]["D"]["value"], "西班牙")
        self.assertEqual(len(self.cloud.writes[0][2]), 6)

    def test_guard_bad_cells(self):
        eu = self.cloud.books["DemoOne"][f.EU]
        for n, col, attr, new in [(1, "E", "value", "改表头"), (18, "L", "formula", None),
                                   (2, "C", "value", "替换"), (2, "M", "value", 0),
                                   (3, "C", "value", "0008")]:
            with self.subTest(n=n, col=col), patch.dict(eu[n][col], {attr: new}), self.assertRaises(ValueError):
                self.approve()
        for flag in ("partial", "block", "hidden"):
            with patch.object(self.cloud, flag, True), self.assertRaises(ValueError):
                self.approve()
        self.assertFalse(self.cloud.writes)

    def test_recheck_plan(self):
        def change():
            self.cloud.books["DemoOne"][f.EU][3]["J"]["value"] = "已占用"
        with self.assertRaises(ValueError):
            self.approve(mutate=change)
        self.assertFalse(self.cloud.writes)

    def test_incomplete_write(self):
        self.cloud.damaged = True
        with self.assertRaises(ValueError):
            self.approve()
        self.assertEqual(len(self.cloud.writes), 1)

    def test_import_timeout(self):
        self.cloud.partial = True
        with self.assertRaises(ValueError):
            f.create()
        self.assertEqual(self.cloud.calls, ["+workbook-import"])

    def test_csv_and_json(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "items.csv"
            path.write_text("SKU 编号,商品名称\n0008,演练收纳袋\n", encoding="utf-8-sig")
            self.assertEqual(f.load_file(path), self.items)
            path = Path(tmp) / "items.json"
            path.write_text(json.dumps({"rows": [{"key": "0008", "name": "演练收纳袋"}] * 2}), encoding="utf-8")
            self.assertEqual(f.load_file(path), self.items)
        for item in ("=123", "\t+23", "-1", "@SUM", "＝2", f.EXAMPLE, 25, "a\nb"):
            with self.assertRaises(ValueError):
                f.products([{"key": item, "name": "演示"}])

    def test_picture_opt_in(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp).resolve() / "prepared.json"
            folder = source.parent / "images"
            folder.mkdir()
            path = folder / ("c"*64 + ".png")
            path.write_bytes((ROOT / "配套" / "assets" / "operations" / "media" / "source-01.png").read_bytes())
            row = {"key": "0008", "name": "演练收纳袋", "imagePath": "../other.png"}
            source.write_text(json.dumps({"rows": [row]}), encoding="utf-8")
            with self.assertRaises(ValueError):
                f.image_sources(source, self.items)
            row["imagePath"] = ".sync-cache/images/" + path.name
            source.write_text(json.dumps({"rows": [row]}), encoding="utf-8")
            files = f.image_sources(source, self.items)
            f.sync("DemoOne", "eu", self.items, files=files)
            self.assertNotIn("POST", self.cloud.calls)
            self.approve(files=files)
            self.assertEqual(self.cloud.calls.count("POST"), 1)
            eu = self.cloud.books["DemoOne"][f.EU]
            for n in (3, 4, 5, 6):
                self.assertEqual(eu[n]["B"]["rich_text"][0]["image_token"], "fakePhoto")
            self.approve(files=files)
            self.assertEqual(self.cloud.calls.count("POST"), 1)

    def test_locations(self):
        for url in ("https://test.feishu.cn/sheets/DemoOne?sheet=unused", "https://test.larksuite.com/sheets/DemoOne/"):
            self.assertEqual(f.workbook_id(url), "DemoOne")
        for url in ("https://test.feishu.cn.example.org/sheets/DemoOne",
                    "https://@feishu.cn/sheets/DemoOne", "http://feishu.cn/sheets/DemoOne",
                    "https://test.feishu.cn/wiki/Example", ""):
            with self.assertRaises(ValueError):
                f.workbook_id(url)


if __name__ == "__main__":
    unittest.main()
