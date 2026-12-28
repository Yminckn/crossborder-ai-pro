"""为原妙手的健康检查提供进程和目录，业务路由保持不变。"""
from pathlib import Path
import os,sys
root=Path(__file__).resolve().parents[2]/'AI项目'/'妙手自动化'
sys.path.insert(0,str(root))
import server
original=server.SettingsHandler.reply
def reply(self,status,content,content_type='application/json'):
    if self.path=='/api/health' and status==200 and isinstance(content,dict) and content.get('service')=='miaoshou-local':
        content={**content,'workspace':str(root),'pid':os.getpid()}
    return original(self,status,content,content_type)
server.SettingsHandler.reply=reply
if __name__=='__main__':server.main()
