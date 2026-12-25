import atexit,json,os,subprocess,time
MESSAGES=os.environ.get('MESSAGES_FILE') or os.path.join(os.path.dirname(os.path.abspath(__file__)),'messages.bin')
def note(out):
    for _ in range(300):  # the fixture job writes this file
        if os.path.exists(MESSAGES) and os.path.getsize(MESSAGES)>=(2000 if 'MESSAGES_FILE' in os.environ else 20101)*640: break
        time.sleep(1)
    else: raise SystemExit('messages.bin is missing')
    def write(when):
        run=lambda *a:subprocess.run(a,capture_output=True,text=True).stdout
        low=[l.split()[-1] for l in run('pmset','-g').splitlines() if 'lowpowermode' in l]
        with open(out+'.power','a') as f: f.write(json.dumps({'when':when,'time':time.strftime('%F %T'),'power':run('pmset','-g','batt').splitlines()[0],'lowPowerMode':low,'load':os.getloadavg()})+'\n')
    write('start'); atexit.register(write,'end')
