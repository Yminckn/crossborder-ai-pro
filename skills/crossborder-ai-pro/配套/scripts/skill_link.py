"""为当前目录创建本地技能入口，不复制业务资料，也不覆盖旧技能。"""
import argparse,os
from pathlib import Path
from pro import PACKAGE,emit,require

NAME='crossborder-ai-pro-local'

def connect(base):
    here=PACKAGE.resolve()
    require((here/'启动工作台.cmd').is_file() and (here/'SKILL.md').is_file(),'请从完整目录安装')
    target=base/NAME
    ref=target/'SKILL.md'
    location=str(here)
    require(not any(c in location for c in '\r\n`'),'请放在普通的本地目录后重试')
    body=f"""---
name: {NAME}
description: 在本机现有跨境 AI 总控目录处理视频工作台、妙手、TikTok Shop 选品、采购、飞书、发布和复盘。沿用本机用户自己的账号与数据。
---

请先从以下安装目录读取 `SKILL.md`，从同一目录调用 `启动工作台.cmd`。若已移动，请用户指定新位置。避免运行其他安装目录的同名文件。

```text
{location}
```
"""
    if target.exists():
        require(ref.is_file() and ref.read_text(encoding='utf-8')==body,'同名技能已存在，保留原样。可直接在新版解压目录使用，或先自行备份旧入口。')
        return ref,False
    target.mkdir(parents=True,exist_ok=False)
    with ref.open('x',encoding='utf-8',newline='\n')as f:f.write(body)
    return ref,True

def main(args):
    p=argparse.ArgumentParser(description='可选。仅注册本机入口，可与旧版并存。')
    p.add_argument('target',choices=('codex','claude'))
    a=p.parse_args(args)
    base=Path.home()/('.agents' if a.target=='codex' else '.claude')/'skills'
    ref,added=connect(base)
    emit({'技能':NAME,'入口':str(ref),'新建':added,'本机工作目录':str(PACKAGE),'提示':'重启客户端后使用。此文件含本机路径，请勿上传。'})
