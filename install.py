"""Copy this skill only, after a user chooses an agent. Does not access the network."""
from pathlib import Path
from tempfile import TemporaryDirectory
import hashlib,shutil,sys
NAME='crossborder-ai-pro'
SRC=Path(__file__).resolve().parent/'skills'/NAME
def main():
    print('本地安装  /  '+NAME+'  ·  1.1.0')
    print('个人非商业化分享，可使用自己的渠道。\n有问题反馈，加微信。打开「开始使用.html」可扫码反馈或咨询定制。抖音「硬核羊群主」 Yminckn。谷歌邮箱 yminckn2@gmail.com。')
    print('1   Codex  ·  用户目录 .agents/skills')
    print('2   Claude Code  ·  用户目录 .claude/skills')
    print('直接回车取消，不会启动服务或更改已有版本。')
    choice=input('请选择 1 或 2  ').strip()
    if choice not in ('1','2'):
        print('已取消安装。');return
    for needed in ('SKILL.md','scripts/pro.py','scripts/feishu.py','scripts/order-status.ps1',
                   'scripts/query-1688.ps1','assets/templates/跨境运营飞书模板.xlsx'):
        if not (SRC/needed).is_file():raise ValueError('解压不完整，缺少 '+needed)
    base=Path.home()/('.agents' if choice=='1' else '.claude')/'skills'
    dest=base/NAME
    if dest.exists() or dest.is_symlink():
        raise ValueError('已存在同名目录，未覆盖。请核对已有版本。位置 '+str(dest))
    if not (SRC/'SKILL.md').is_file():raise ValueError('请先完整解压对应版本的 ZIP。')
    base.mkdir(exist_ok=True,parents=True)
    if not base.resolve().is_relative_to(Path.home().resolve()):raise ValueError('目标目录位于用户目录之外，请手动选择安装位置。')
    with TemporaryDirectory(dir=base,prefix='install-') as tmp:
        staged=Path(tmp)/NAME
        for f in SRC.rglob('*'):
            if f.is_symlink() or not f.resolve().is_relative_to(SRC.resolve()):raise ValueError('发现外部链接，已停止。')
            if not f.is_file() or '__pycache__' in f.parts or f.suffix=='.pyc':continue
            to=staged/f.relative_to(SRC)
            to.parent.mkdir(parents=True,exist_ok=True)
            shutil.copyfile(f,to)
            if hashlib.sha256(f.read_bytes()).digest()!=hashlib.sha256(to.read_bytes()).digest():raise ValueError('复制核验未通过。')
        if dest.exists():raise ValueError('目标版本已存在。')
        staged.rename(dest)
    print('已安装到 '+str(dest))
    print('飞书模板  '+str(dest/'assets'/'templates'/'跨境运营飞书模板.xlsx'))
    print('1688 查询指南  '+str(dest/'references'/'orders.md'))
    print('问题反馈与定制  '+str(dest/'assets'/'contact'/'联系作者.html'))
    print('在新对话中请求使用 '+NAME+' 做一次本地演示。')
if __name__=='__main__':
    try:main()
    except (ValueError,OSError,EOFError) as exc:sys.exit(str(exc))

