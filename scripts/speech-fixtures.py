"""Rebuild only the two project-authored speech fixtures. eSpeak NG 1.52, ffmpeg."""
import json, hashlib, subprocess, pathlib, wave, io
P=pathlib.Path
def digest(x):
    return 'sha256:'+hashlib.sha256(x if isinstance(x,bytes) else x.encode()).hexdigest()
def stable(o):
    return json.dumps(o,ensure_ascii=False,sort_keys=True,separators=(',',':'))
def voice(text,v):
    audio=subprocess.check_output(['espeak-ng','--stdout','-v',v,'-s','155',text])
    with wave.open(io.BytesIO(audio)) as w:
        assert w.getframerate()==22050 and w.getnchannels()==1
        raw=w.readframes(w.getnframes())
    assert len(set(raw))>32
    # Resample independently so every concatenation boundary is an exact integer ms.
    pcm=subprocess.check_output(['ffmpeg','-loglevel','error','-threads','1','-f','s16le','-ar','22050','-i','-','-ar','16000','-f','s16le','-'],input=raw)
    return pcm+bytes(-len(pcm)%32)
def make(name,rows,summaries,per,chapter):
    folder=P('apps/web/public')/name
    folder.mkdir(exist_ok=True)
    m=json.loads(P('fixtures/F-A.json').read_text())['manifest']
    cv=name+'-speech-1'
    texts={}
    def R(a,b):return dict(contentVersionId=cv,start=a,end=b)
    source='\n'.join(z.replace('|','') for _,z,*_ in rows)
    texts['source-text']=source
    m['source'].update(id=cv+'-source',bookId=name,digest=digest(source),provenanceRef='original-20261228')
    m['content'].update(id=cv,bookId=name,sourceDocumentId=cv+'-source',manifestDigest='')
    m['context'].update(id=cv+'-ctx',bookId=name,contentVersionId=cv,localActorId='local-reader')
    for track,key in zip(m['tracks'],['targetTrackVersion','nativeTrackVersion']):
        track.update(contentVersionId=cv,version=cv+key)
        m['context'][key]=track['version']
    for k in ['structures','assets','representations','anchors']:m[k]=[]
    def structure(kind,a,b):
        m['structures'].append(dict(id=kind+str(a),kind=kind,range=R(a,b)))
    def rep(role,kind,parts):
        a,b=parts[0][0],parts[-1][1]
        rid=role+'-'+kind+str(a)
        text='';spans=[];pcm=b'';v='en-gb' if role=='target_full' else 'cmn'
        cuts=[dict(ordinal=a,status='trusted',mediaMs=0,evidenceRef='pcm-16000')]
        for i,j,line in parts:
            if text:text+=' '
            spans.append(dict(id=rid+'-'+str(i),range=R(i,j),start=len(text),end=len(text)+len(line)))
            text+=line
            pcm+=voice(line,v)
            cuts.append(dict(ordinal=j,status='trusted',mediaMs=len(pcm)//32,evidenceRef='pcm-16000'))
        texts[rid]=text
        track=next((t for t in m['tracks'] if t['role']==role),None)
        r=dict(id=rid,version=cv+'-'+rid,range=R(a,b),language=track['language'] if track else 'zh-Hans',role=role,kind=kind,textDigest=digest(text),textRef=rid,quality='reviewed',coverageKind='full' if track else 'explanation' if kind=='explanation' else 'reduced',provenanceRef='authored-fixture',contextRanges=[],spans=spans)
        if track:r['trackVersion']=track['version']
        m['representations'].append(r)
        flac=subprocess.check_output(['ffmpeg','-loglevel','error','-threads','1','-f','s16le','-ar','16000','-i','-','-f','flac','-'],input=pcm)
        (folder/(rid+'.flac')).write_bytes(flac)
        m['assets'].append(dict(id=rid,version=cv,contentVersionId=cv,representationId=rid,representationVersion=r['version'],textDigest=r['textDigest'],mediaDigest=digest(flac),durationMs=len(pcm)//32,codec='flac',voiceRef=v,synthesisParamsRef='espeak-ng-1.52-155',provenanceRef='local-original',boundaries=cuts))
    off=idx=0
    for i,(en,zh,short,note) in enumerate(rows):
        if i%chapter==0:ch=idx
        if i%per==0:para=idx;target=[];native=[];simple=[];notes=[]
        if i%2==0:sem=idx
        start=idx
        assert en.count('|')==zh.count('|')
        for e,z in zip(en.split('|'),zh.split('|')):
            structure('phrase',idx,idx+1)
            target.append((idx,idx+1,e));native.append((idx,idx+1,z))
            m['anchors'].append(dict(id='a'+str(idx),ordinal=idx,chapterId='chapter'+str(ch),sourceLocator=dict(kind='unicode_code_point',start=off,end=off+len(z))))
            off+=len(z);idx+=1
        off+=1
        simple.append((start,idx,short))
        if note:notes.append((start,idx,note))
        structure('sentence',start,idx)
        if i%2==1:structure('semantic',sem,idx)
        if (i+1)%chapter==0:structure('chapter',ch,idx)
        if (i+1)%per==0:
            structure('paragraph',para,idx)
            rep('target_full','full',target);rep('native_full','full',native)
            rep('native_support','simplified',simple)
            rep('native_support','summary',[(para,idx,summaries[i//per])])
            for note in notes:rep('native_support','explanation',[note])
    m['content']['anchorCount']=idx
    m['content']['manifestDigest']=digest(stable(m))
    (folder/'book.json').write_text(stable(dict(manifest=m,texts=texts)))
    print(name,idx,len(m['assets']),flush=True)
f=json.loads(P('fixtures/F-A.json').read_text())
a=f['texts']
en=[]
for r in f['manifest']['representations']:
    if r['role']=='target_full':
        for i in range(r['range']['start'],r['range']['end']):
            en.append(' '.join(a[r['textRef']][s['start']:s['end']] for s in r['spans'] if s['range']['start']==i))
zh=a['source-text'].splitlines()
en[0]=en[0].replace(', ',',|');zh[0]=zh[0].replace('，','，|')
make('F-A',[(en[i],zh[i],a[f'native_support-simplified-{i}-{i+1}-txt'],a.get(f'native_support-explanation-{i}-{i+1}-txt')) for i in range(12)],[a[f'native_support-summary-{i}-{i+3}-txt'] for i in range(0,12,3)],3,6)
lines=P('fixtures/F-B.txt').read_text().splitlines()
make('F-B',[x.split('\t') for x in lines if '\t' in x],[x[2:] for x in lines if x.startswith('@ ')],4,16)
