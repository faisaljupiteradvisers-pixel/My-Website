# PC recorder: login ends (also in the middle of a call), login window.
import os,sys,tempfile,time,threading,pathlib
tmp=tempfile.mkdtemp(prefix="ffk_"); os.environ["APPDATA"]=tmp; sys.dont_write_bytecode=True
sys.path.insert(0,sys.argv[1] if len(sys.argv)>1 else str(pathlib.Path(__file__).resolve().parents[1]/"pc-recorder")); import followfk_recorder as r
bad=0
def ok(n,c):
    global bad; print("PASS" if c else "FAIL",n); bad+=not c
# token refresh: what counts as "login ended"
class Resp:
    def __init__(s,c): s.status_code=c; s.ok=c<300; s.text="x"
    def json(s): return {"msg":"m"}
real=r.requests.post
for code,stay in ((400,False),(401,False),(429,True),(408,True),(500,True)):
    r.save_state(refresh="x",access="y",expires_at=0,user_id="u",email="e@x"); r.requests.post=lambda *a,c=code,**k:Resp(c)
    try: r.cloud.token()
    except r.Cloud.Error: pass
    ok(f"HTTP {code}: login {'kept' if stay else 'ended'}",r.cloud.logged_in()==stay)
r.requests.post=real
# logged out in the middle of a Zoom call
r._call_app_registry=lambda b:None; r.call_window_title=lambda:""; r.cloud.app_config=lambda:{}; r.check_for_update=lambda:False; r.autostart_enabled=lambda:False
apps=["zoom.exe"]; r.apps_recording_now=lambda:list(apps); ev=[]
class FR:
    active=False;started=0;name_hint="";source="";uid="";level_mic=0
    def start(s,x): s.active=True;s.started=time.time();s.source=x;ev.append("start")
    def stop(s): s.active=False;ev.append("stop")
    def save_part(s): pass
r.save_state(refresh="x",access="y",expires_at=time.time()+9999)
e=r.Engine(lambda:None); e.rec=FR(); e._beat=lambda **k:None; threading.Thread(target=e._watch,daemon=True).start()
time.sleep(4); r.cloud.sign_out(); time.sleep(5); ok("logged out mid-call: recording goes on",ev==["start"] and e.rec.active)
apps.clear(); time.sleep(6); ok("call ends: recording is saved",ev==["start","stop"]); apps.append("zoom.exe"); time.sleep(6); ok("logged out: no new recording",ev==["start","stop"]); e._stop.set()
# the on / off button: CRM off = saved and nothing new, on = works again (real switch code)
apps.clear(); r.save_state(refresh="x",access="y",expires_at=time.time()+9999,paused=False,switch_seen=True,switch_push=False); ev.clear()
crm=[True]; r.cloud.recording_switch=lambda s=None:(crm.__setitem__(0,s) if s is not None else None) or crm[0]
e=r.Engine(lambda:None); e.rec=FR(); e._beat=lambda **k:None; threading.Thread(target=e._watch,daemon=True).start()
apps.append("zoom.exe"); time.sleep(5); ok("button ON: call is recorded",ev==["start"])
crm[0]=False; e._sync_switch(); time.sleep(4); ok("button OFF in the CRM: recording stops and is saved",ev==["start","stop"]); time.sleep(5); ok("button OFF: the same call is not recorded again",ev==["start","stop"])
crm[0]=True; e._sync_switch(); time.sleep(6); ok("button ON again: records again",ev==["start","stop","start"])
r.save_state(paused=True,switch_push=True); e._sync_switch(); time.sleep(3); ok("OFF in the recorder window: CRM follows",crm[0] is False and ev[-1]=="stop"); e._stop.set(); time.sleep(3)
# real window
r.save_state(refresh="x",access="y",expires_at=time.time()+9999); r.Engine.start=lambda s:None
import socket; srv=socket.socket(); srv.bind(("127.0.0.1",0)); srv.listen()
a=r.App(True,srv); a.engine.rec=FR(); pump=lambda s:[(a.root.update(),time.sleep(.05)) for _ in range(int(s*20))]
pump(1.5); ok("logged in + background: window hidden",a.root.state()=="withdrawn")
r.cloud.sign_out(); pump(2.5); ok("login ended: window opens",a.root.state()=="normal")
def entries(w): return [x for c in w.winfo_children() for x in ([c] if c.winfo_class()=="TEntry" else entries(c))]
es=entries(a.frame); es[1].insert(0,"secret"); pump(3.5); ok("typed password stays",bool(es[1].winfo_exists()) and es[1].get()=="secret")
print("FAILED" if bad else "ALL PASSED",bad); sys.stdout.flush(); os._exit(bool(bad))