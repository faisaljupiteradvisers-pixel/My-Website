# PC recorder: unfinished calls, disk full, stale Zoom entry, start / stop. No real microphone is used.
import os,sys,tempfile,subprocess,time,json,pathlib
tmp=tempfile.mkdtemp(prefix="ffk_"); os.environ["APPDATA"]=tmp
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[1]/"pc-recorder")); sys.dont_write_bytecode=True
import numpy as np, soundfile as sf, followfk_recorder as r
bad=0
def ok(n,c):
    global bad; print("PASS" if c else "FAIL",n); bad+=not c
Q=r.QUEUE_DIR; assert str(Q).startswith(tmp)
def tone(s,amp=6000): return (np.sin(np.arange(int(s*16000))*.1)*amp).astype(np.int16).tobytes()
def clean():
    for f in Q.iterdir(): f.unlink()
def raw(b,mic,pc,part=None,odd=False):
    (Q/(b+".mic.raw")).write_bytes(mic+(b"x" if odd else b"")); (Q/(b+".pc.raw")).write_bytes(pc)
    if part: (Q/(b+".part")).write_text(json.dumps(part))
names=lambda: sorted(p.name for p in Q.iterdir())
B="pc_20261225_085815_734"
# killed process
code="import sys,time\na=open(sys.argv[1]+'.mic.raw','wb');b=open(sys.argv[1]+'.pc.raw','wb')\nd=bytes.fromhex('401f')*16000\nfor i in range(40): a.write(d);b.write(d)\na.flush();b.flush();print('go',flush=True);time.sleep(60)"
p=subprocess.Popen([sys.executable,"-c",code,str(Q/B)],stdout=subprocess.PIPE); p.stdout.readline()
r.recover_unfinished(); ok("file in use by another copy is left alone",names()==[B+".mic.raw",B+".pc.raw"])
p.kill(); p.wait(); r.recover_unfinished()
ok("killed mid-call is recovered",names()==[B+".json",B+".ogg"])
m=json.loads((Q/(B+".json")).read_text()); i=sf.info(str(Q/(B+".ogg")))
ok("length, stereo and start time right",m["seconds"]==40 and i.channels==2 and abs(i.duration-40)<.2 and m["recorded_at"].startswith("2026-12-25T03:58:15"))
r.recover_unfinished(); ok("second start makes no duplicate",names()==[B+".json",B+".ogg"]); clean()
raw(B,tone(200),tone(200),{"source":"Zoom","name_hint":"Test","started":1798171095.7},odd=True); r.recover_unfinished()
m=json.loads((Q/(B+".json")).read_text()); ok("cut-off sample + Zoom name kept",m["source"]=="Zoom" and m["name_hint"]=="Test" and m["seconds"]==200); clean()
raw(B,tone(8),tone(8)); r.recover_unfinished(); ok("too short is dropped",names()==[]); clean()
raw(B,tone(60,0),tone(60,0)); r.recover_unfinished(); ok("silent is dropped",names()==[]); clean()
# save fails -> raw kept, then recovered
raw(B,tone(60),tone(60)); real=r.sf.SoundFile
def boom(*a,**k): raise OSError("disk full")
r.sf.SoundFile=boom
rec=r.Recorder(); rec.active=True; rec._base=Q/B; rec.started=time.time()-60; rec._mic_raw=open(Q/(B+".mic.raw"),"ab"); rec._pc_raw=open(Q/(B+".pc.raw"),"ab")
try: rec.stop()
except OSError: pass
ok("disk full keeps the audio",B+".mic.raw" in names())
for _ in range(5): r.recover_unfinished()
ok("gives up after 3 tries, keeps audio",json.loads((Q/(B+".part")).read_text())["tries"]==3 and B+".mic.rec" in names())
r.sf.SoundFile=real; (Q/(B+".part")).unlink(); r.recover_unfinished(); ok("works once disk is free",names()==[B+".json",B+".ogg"]); clean()
# normal stop
raw(B,tone(60),tone(60)); rec=r.Recorder(); rec.active=True; rec._base=Q/B; rec.source="Zoom"; rec.started=time.time()-60; rec._mic_raw=open(Q/(B+".mic.raw"),"ab"); rec._pc_raw=open(Q/(B+".pc.raw"),"ab"); rec.save_part()
ok("normal stop saves",rec.stop()["seconds"]==60 and names()==[B+".json",B+".ogg"]); clean()
# 1 hour
raw(B,tone(600),tone(600)); t=time.time(); r.recover_unfinished(); ok(f"10 minute Zoom recovered in {time.time()-t:.0f}s, {(Q/(B+'.ogg')).stat().st_size/1e6:.1f} MB (limit 50)",json.loads((Q/(B+".json")).read_text())["seconds"]==600); clean()
# detection
r._call_app_registry=lambda b:"Zoom"; r.call_window_title=lambda:""
for n,apps,w in (("stale Zoom entry, mic free",[],None),("Zoom really in a meeting",["zoom.exe"],"Zoom"),("only another program uses mic",["obs64.exe"],None),("unknown program: ask registry",[""],"Zoom"),("Windows cannot tell: ask registry",None,"Zoom"),("WhatsApp call",["whatsapp.root.exe"],"WhatsApp")):
    r.apps_recording_now=lambda a=apps:a; ok("detect: "+n,r.call_app_using_mic(True)==w)
# engine loop: Zoom ends -> finish; stale registry must not keep it going
class FR:
    active=False;started=0;name_hint="";source="";uid=""
    def start(s,x): s.active=True;s.started=time.time();s.source=x;log_.append("start")
    def stop(s): s.active=False;log_.append("stop")
    def save_part(s): pass
log_=[]; e=r.Engine(lambda:None); e.rec=FR(); e._beat=lambda **k:None; r.cloud.logged_in=lambda:True; r.cloud.app_config=lambda:{}
state=["zoom.exe"]; r.apps_recording_now=lambda:list(state); import threading; threading.Thread(target=e._watch,daemon=True).start()
time.sleep(5); a=list(log_); state.clear(); time.sleep(6); e._stop.set()
ok("engine: Zoom starts, stops when mic is free",a==["start"] and log_==["start","stop"])
print("FAILED" if bad else "ALL PASSED",bad); sys.stdout.flush(); os._exit(bool(bad))