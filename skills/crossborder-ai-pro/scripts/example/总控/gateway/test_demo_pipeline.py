"""自动化回归测试：验证脱敏视频制作与排期发布 Demo 的全套核心护栏。
覆盖：
1. 跨 SKU 图片自动隔离（Warm White 1 Pack 绝不混入 RGB 2 Pack 图）与千分位裁图；
2. 人工审阅卡点（--review-crop 改框、--review-script 切换受众方向）与断点续跑；
3. 付费模型未知状态拦截锁与 --retry-model 恢复；
4. 成片前 3 秒钩子指纹备份、满额账号跳过路由与默认 submitted=False 发布演练护栏。
"""
from contextlib import redirect_stdout
import io
import json
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

import video_pipeline as pipe


DEMO_SERVER = pipe.SIBLING_DEMO_SERVER


class DemoPipelineTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory(prefix="course-demo-test-")
        cls.addClassCleanup(cls.tmp.cleanup)
        cls.cache_root = Path(cls.tmp.name) / "cache"

        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            cls.port = s.getsockname()[1]

        cls.base_url = f"http://127.0.0.1:{cls.port}"
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        cls.proc = subprocess.Popen(
            [sys.executable, "-B", str(DEMO_SERVER), "--port", str(cls.port)],
            cwd=DEMO_SERVER.parent,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=creationflags,
        )
        cls.addClassCleanup(cls._stop_server)

        client = pipe.WorkbenchClient(cls.base_url)
        for _ in range(80):
            try:
                if client.json("/api/workspace/health").get("ok"):
                    return
            except Exception:
                time.sleep(0.1)
        raise RuntimeError("测试工作台未就绪")

    @classmethod
    def _stop_server(cls):
        if cls.proc.poll() is None:
            cls.proc.terminate()
            cls.proc.wait(timeout=5)

    def run_cli(self, action: str, batch: str, *extra: str) -> dict:
        argv = ["video_pipeline.py", action, batch, "--base-url", self.base_url]
        if action != "resume":
            argv += [
                "--product-id", "1739900001234567890",
                "--sku", "Warm White - 1 Pack",
                "--market", "us",
                "--name", "磁吸补光灯",
            ]
        argv.extend(extra)
        buf = io.StringIO()
        with patch.object(pipe, "CACHE_ROOT", self.cache_root), patch.object(sys, "argv", argv), redirect_stdout(buf):
            pipe.main()
        return json.loads(buf.getvalue())

    def test_full_run_and_dry_run_publish_guard(self):
        res = self.run_cli("run", "auto-warm")
        self.assertEqual(res["stage"], "complete")
        # 4 张总图里自动排除了 RGB Pro - 2 Pack 的专属图，因此候选图为 3 张
        self.assertEqual(res["candidateImages"], 3)
        # 默认必须处于 Dry-Run 演练保护状态（不直接发外网）
        self.assertFalse(res["submittedToLive"])
        # A 账号 3/3 已满，自动路由到第二个账号 @cozydesk_us_lab
        self.assertEqual(res["scheduledAccount"], "@cozydesk_us_lab")

        folder = Path(res["batchFolder"])
        self.assertTrue((folder / "全流程审阅.html").exists())
        self.assertTrue((folder / "演练回执.json").exists())
        self.assertTrue((folder / res["videoFile"]).exists())

    def test_human_review_checkpoints_and_direction_switch(self):
        r1 = self.run_cli("run", "human-gate", "--mode", "audience", "--direction", "1", "--review-crop", "--review-script")
        self.assertEqual(r1["stage"], "review-crop")
        folder = Path(r1["batchFolder"])

        # 模拟人工微调千分位裁切宽度
        plans = pipe.read_json(folder / "crop.json")
        plans[0]["boxes"][0]["w"] = 520
        pipe.write_json(folder / "crop.json", plans)

        r2 = self.run_cli("resume", "human-gate", "--accept", "crop")
        self.assertEqual(r2["stage"], "review-script")

        # 模拟人工在审稿阶段切换到第 2 个受众方向
        r3 = self.run_cli("resume", "human-gate", "--change-direction", "2")
        self.assertEqual(r3["stage"], "review-script")

        r4 = self.run_cli("resume", "human-gate", "--accept", "script")
        self.assertEqual(r4["stage"], "complete")
        state = pipe.read_json(folder / "state.json")
        self.assertIn("2. 极简桌面改造", state["direction"])

    def test_unknown_paid_call_protection(self):
        r = self.run_cli("prepare", "net-drop")
        folder = Path(r["batchFolder"])
        pipe.write_json(folder / "crop-model-request.json", {"route": "/api/pub/crop-plan"})
        with self.assertRaisesRegex(ValueError, "防重复扣费"):
            self.run_cli("resume", "net-drop")
        recovered = self.run_cli("resume", "net-drop", "--retry-model")
        self.assertEqual(recovered["stage"], "complete")


if __name__ == "__main__":
    unittest.main(verbosity=2)
