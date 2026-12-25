# PC recorder: two CRM accounts on one PC. A small fake cloud checks which account gets which call.
import os,sys,tempfile,time,threading,json,pathlib,re
tmp=tempfile.mkdtemp(prefix="ffk_"); os.environ["APPDATA"]=tmp; sys.dont_write_bytecode=True
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[1]/"pc-recorder")); import followfk_recorder as r
bad=0
def ok(n,c):
    global bad; print("PASS" if c else "FAIL",n); bad+=not c
dev={}; files=[]; jobs=[]; down=set(); gone=set()
class Resp:
    def __init__(s,c,j=None): s.status_code=c; s.ok=c<300; s._j=j; s.text=json.dumps(j)
    def json(s): return s._j
def tok(u): return {"access_token":"T-"+u,"refresh_token":"R-"+u,"expires_in":3600,"user":{"id":u,"email":u+"@x"}}
def post(url,json=None,**k):
    if "password" in url: u=json["email"].split("@")[0]; gone.discard(u); return Resp(200,tok(u))
    u=json["refresh_token"][2:]; return Resp(400,{"msg":"gone"}) if u in gone else Resp(200,tok(u))
def request(m,url,headers=None,json=None,data=None,**k):
    u=headers["Authorization"][9:]
    if u in down: raise OSError("offline")
    if u in gone: return Resp(401,{})
    if "/storage/" in url: p=url.split("/recordings/")[1]; files.append((u,p.split("/")[0])); return Resp(200 if p.startswith(u+"/") else 403,{})
    if "call_jobs" in url: jobs.append(u); return Resp(201)
    q=re.search(r"user_id=eq\.(\w+)&",url)
    if m=="POST": dev.setdefault(u,{"recording_on":True}).update(json[0]); return Resp(201)
    if q.group(1)!=u or u not in dev: return Resp(200,[])
    if m=="PATCH": dev[u].update(json)
    return Resp(200,[{"recording_on":dev[u]["recording_on"]}])
r.requests.post=post; r.requests.request=request
r.cloud.app_config=lambda:{}; r.check_for_update=lambda:False; r.autostart_enabled=lambda:False; r.set_autostart=lambda on:None
apps=[]; r.apps_recording_now=lambda:list(apps); r._call_app_registry=lambda b:None; r.call_window_title=lambda:""
class FR(r.Recorder):
    def start(s,x): s.active=True; s.started=time.time(); s.source=x; s.uid=r.load_state().get("user_id") or ""; s.t=r.datetime.now().strftime("pc_%H%M%S%f")
    def stop(s):
        s.active=False; (r.QUEUE_DIR/(s.t+".ogg")).write_bytes(b"x"); m={"file":s.t+".ogg","source":s.source,"seconds":60,"recorded_at":"2026-12-25T00:00:00","uid":s.uid}
        (r.QUEUE_DIR/(s.t+".json")).write_text(json.dumps(m)); return m
    def save_part(s): pass
e=r.Engine(lambda:None); e.rec=FR(); e._dev=(True,True)
def cycle(n=3):   # what the upload loop does
    for _ in range(n):
        e._sync_accounts()
        if r.cloud.logged_in(): e._sync_switch(); e._beat(quick=True)
        for f in e.pending(): e._upload_one(f)
def wait(c,s=12):
    t=time.time()
    while time.time()-t<s and not c(): time.sleep(.1)
    return c()
cur=lambda:r.load_state().get("user_id")
r.cloud.sign_in("aaa@x","p"); cycle(); ok("one account: works as before",cur()=="aaa" and dev["aaa"]["recording_on"] and not r.load_state().get("others"))
r.cloud.sign_in("bbb@x","p"); cycle(); ok("second account added: it is on, the first is off",cur()=="bbb" and dev["bbb"]["recording_on"] and not dev["aaa"]["recording_on"])
ok("first account shows this PC as paused",dev["aaa"]["setup"]["paused"] is True)
cycle(4); ok("no jumping back and forth",cur()=="bbb")
threading.Thread(target=e._watch,daemon=True).start()
def call():
    apps.append("zoom.exe"); a=wait(lambda:e.rec.active); apps.clear(); return a and wait(lambda:e.pending() and not e.rec.active)
ok("call is recorded",call()); cycle(1); ok("call 1 is in B only",jobs==["bbb"] and files==[("bbb","bbb")])
dev["aaa"]["recording_on"]=True; cycle(); ok("ON pressed in A's CRM: A in use, B off by itself",cur()=="aaa" and dev["aaa"]["recording_on"] and not dev["bbb"]["recording_on"])
call(); cycle(1); ok("call 2 is in A only",jobs==["bbb","aaa"] and files[-1]==("aaa","aaa"))
dev["aaa"]["recording_on"]=False; cycle(); apps.append("zoom.exe"); time.sleep(5); ok("both off: nothing is recorded",not e.rec.active and r.load_state()["paused"]); apps.clear(); time.sleep(1)
dev["bbb"]["recording_on"]=True; cycle(); ok("A off, B on: B in use",cur()=="bbb" and not r.load_state()["paused"])
apps.append("zoom.exe"); wait(lambda:e.rec.active); dev["aaa"]["recording_on"]=True; cycle(1); ok("switched in the middle of a call: new part belongs to A",wait(lambda:e.rec.active and e.rec.uid=="aaa")); apps.clear(); wait(lambda:len(e.pending())==2 and not e.rec.active); cycle(1)
ok("first part in B, second part in A",sorted(jobs[2:])==["aaa","bbb"] and all(a==b for a,b in files))
down.add("aaa"); dev["bbb"]["recording_on"]=True; cycle(); ok("internet error while switching: B in use",cur()=="bbb"); down.clear(); cycle(); ok("old account is turned off once it answers",not dev["aaa"]["recording_on"] and cur()=="bbb")
call(); gone.add("bbb"); n=len(jobs); r.cloud._put("",expires_at=0); cycle(1); ok("login of B ended: its call waits",len(e.pending())==1 and len(jobs)==n and not r.cloud.logged_in())
dev["aaa"]["recording_on"]=True; cycle(); ok("A still works and does not get B's call",cur()=="aaa" and len(e.pending())==1 and len(jobs)==n)
r.cloud.sign_in("bbb@x","p"); cycle(); ok("B logs in again: its call arrives in B",jobs[n:]==["bbb"] and not e.pending())
e._stop.set()
# the state file is never read half written
bads=[]; stop=[0]
def rd():
    while not stop[0]:
        if r.load_state().get("user_id")!="bbb": bads.append(1)
ts=[threading.Thread(target=rd,daemon=True) for _ in range(3)]; [t.start() for t in ts]
for i in range(300): r.save_state(x=i)
stop[0]=1; [t.join() for t in ts]; ok("state file safe while it is written (300 writes)",not bads and r.load_state()["x"]==299)
# window
r.Engine.start=lambda s:None; r.cloud.heartbeat=lambda *a:None
import socket; srv=socket.socket(); srv.bind(("127.0.0.1",0)); srv.listen()
a=r.App(False,srv); a.root.update()
def texts(w): return " | ".join([str(c.cget("text")) for c in w.winfo_children() if c.winfo_class() in("Label","Button","Checkbutton")]+[texts(c) for c in w.winfo_children()])
ok("window lists both accounts","Calls go to: bbb@x" in texts(a.frame) and "aaa@x" in texts(a.frame) and "Add another CRM account" in texts(a.frame))
ok("everything fits in the window",a.frame.winfo_reqheight()<=a.root.winfo_height()); print("height",a.frame.winfo_reqheight(),a.root.winfo_height())
a.engine.use("aaa"); a.refresh(); a.root.update(); ok("window follows a switch","Calls go to: aaa@x" in texts(a.frame)); a.login(add=True); a.root.update(); a.refresh(); ok("add-account page stays open","Add another account" in texts(a.frame))
a.logout(); a.root.update(); ok("log out of one: the other stays, recording off",cur()=="bbb" and r.cloud.logged_in() and r.load_state()["paused"])
print("FAILED" if bad else "ALL PASSED",bad); sys.stdout.flush(); os._exit(bool(bad))