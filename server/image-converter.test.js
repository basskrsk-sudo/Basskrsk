'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createImageConverter,storeUploadedImage}=require('./image-converter');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');

test('ImageMagick is asynchronous: unrelated timers run while conversion is active',async()=>{
  let finish;
  const pending=new Promise(resolve=>{finish=resolve});
  const calls=[];
  const convert=createImageConverter(async(command,args,options)=>{
    calls.push({command,args,options});
    await pending;
  });
  const job=convert(['input.png','output.webp']);
  let ticked=false;
  await new Promise(resolve=>setImmediate(()=>{ticked=true;resolve()}));
  assert.equal(ticked,true,'event loop must remain responsive while process works');
  assert.equal(calls[0].command,'magick');
  assert.equal(calls[0].options.timeout,30000);
  finish();
  await job;
});

test('uploads are converted one at a time rather than overloading Amvera',async()=>{
  let releaseFirst;
  const hold=new Promise(resolve=>{releaseFirst=resolve;});
  const calls=[];
  const convert=createImageConverter(async(_command,args)=>{
    calls.push(args[0]);
    if(args[0]==='one')await hold;
  });
  const first=convert(['one']);
  const second=convert(['two']);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls,['one']);
  releaseFirst();
  await Promise.all([first,second]);
  assert.deepEqual(calls,['one','two']);
});

test('ImageMagick 7 fallback preserves ImageMagick 6 installations',async()=>{
  const commands=[];
  const convert=createImageConverter(async(command)=>{
    commands.push(command);
    if(command==='magick')throw Object.assign(new Error('missing'),{code:'ENOENT'});
  });
  await convert(['source.png','destination.webp']);
  assert.deepEqual(commands,['magick','convert']);
});

test('a failed image does not block later conversions',async()=>{
  let calls=0;
  const convert=createImageConverter(async()=>{
    calls++;
    if(calls===1)throw new Error('corrupt image');
  });
  await assert.rejects(convert(['bad']),/corrupt image/);
  await convert(['good']);
  assert.equal(calls,2);
});


test('excess image uploads receive 503 instead of saturating container memory',async()=>{
  let release;
  const wait=new Promise(resolve=>{release=resolve;});
  const convert=createImageConverter(async()=>wait);
  const active=convert(['active.png']);
  const queued1=convert(['queued1.png']);
  const queued2=convert(['queued2.png']);
  await assert.rejects(convert(['overflow.png']),error=>
    error.statusCode===503&&/занят/.test(error.message));
  release();
  await Promise.all([active,queued1,queued2]);
});


test('photo conversion caps ImageMagick RAM, mapped memory and threads',async()=>{
  const seen=[];
  const convert=createImageConverter(async(_command,_args,options)=>{seen.push(options);});
  await convert(['image.jpg','image.webp']);
  assert.equal(seen.length,1);
  assert.equal(seen[0].env.MAGICK_MEMORY_LIMIT,'64MiB');
  assert.equal(seen[0].env.MAGICK_MAP_LIMIT,'128MiB');
  assert.equal(seen[0].env.MAGICK_DISK_LIMIT,'256MiB');
  assert.equal(seen[0].env.MAGICK_THREAD_LIMIT,'1');
});

async function uploadFixture(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'hm-image-test-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const tempRoot=path.join(root,'local'),persistentRoot=path.join(root,'data');
  await fs.mkdir(tempRoot);
  const uploads=path.join(persistentRoot,'uploads');
  await fs.mkdir(uploads,{recursive:true});
  return {tempRoot,persistentRoot,uploads,destination:path.join(uploads,'product.webp'),
    fallbackDestination:path.join(uploads,'salon.jpg'),extension:'jpg',resize:'800x800>',quality:'85'};
}

test('photo input and converted output stay off /data until the single final publish',async t=>{
  const f=await uploadFixture(t);
  const original=Buffer.from('original high resolution photo');
  const compressed=Buffer.from('small webp');
  const result=await storeUploadedImage(original,{...f,convert:async args=>{
    assert.equal(path.dirname(args[0]),path.dirname(args.at(-1)));
    assert.equal(path.dirname(path.dirname(args[0])),f.tempRoot);
    assert.deepEqual(await fs.readFile(args[0]),original);
    assert.deepEqual(await fs.readdir(f.uploads),[]);
    assert.deepEqual(args.slice(1,-1),['-auto-orient','-resize','800x800>','-quality','85']);
    await fs.writeFile(args.at(-1),compressed);
    assert.deepEqual(await fs.readdir(f.uploads),[]);
  }});
  assert.equal(result.path,f.destination);
  assert.equal(result.conversionError,null);
  assert.deepEqual(await fs.readdir(f.uploads),['product.webp']);
  assert.deepEqual(await fs.readFile(f.destination),compressed);
  assert.deepEqual(await fs.readdir(f.tempRoot),[]);
});

test('salon fallback persists only the verified original, discarding partial conversion',async t=>{
  const f=await uploadFixture(t),original=Buffer.from('validated salon photo');
  const failure=new Error('missing delegate');
  const result=await storeUploadedImage(original,{...f,convert:async args=>{
    await fs.writeFile(args.at(-1),'partial output');throw failure;
  }});
  assert.equal(result.path,f.fallbackDestination);
  assert.equal(result.conversionError,failure);
  assert.deepEqual(await fs.readdir(f.uploads),['salon.jpg']);
  assert.deepEqual(await fs.readFile(f.fallbackDestination),original);
  assert.deepEqual(await fs.readdir(f.tempRoot),[]);
});

test('overload and product conversion failure leave neither raw nor partial persistent photos',async t=>{
  const f=await uploadFixture(t),original=Buffer.from('photo');
  await assert.rejects(storeUploadedImage(original,{...f,convert:async()=>{
    throw Object.assign(new Error('busy'),{statusCode:503});
  }}),error=>error.statusCode===503);
  await assert.rejects(storeUploadedImage(original,{...f,fallbackDestination:null,convert:async args=>{
    await fs.writeFile(args.at(-1),'partial');throw new Error('bad image');
  }}),/bad image/);
  assert.deepEqual(await fs.readdir(f.uploads),[]);
  assert.deepEqual(await fs.readdir(f.tempRoot),[]);
});

test('persistent publish failure does not fall back or leak a staged photo',async t=>{
  const f=await uploadFixture(t);
  await fs.mkdir(f.destination);
  await assert.rejects(storeUploadedImage(Buffer.from('original'),{...f,convert:async args=>{
    await fs.writeFile(args.at(-1),'converted');
  }}));
  assert.deepEqual(await fs.readdir(f.uploads),['product.webp']);
  assert.deepEqual(await fs.readdir(f.tempRoot),[]);
});

test('reject a temporary workspace inside persistent storage',async t=>{
  const f=await uploadFixture(t);
  await assert.rejects(storeUploadedImage(Buffer.from('photo'),{...f,tempRoot:f.uploads,
    convert:async()=>assert.fail('must not convert')}),/outside persistent storage/);
  assert.deepEqual(await fs.readdir(f.uploads),[]);
});

test('limit simultaneous upload workspaces before touching temporary storage',async t=>{
  const f=await uploadFixture(t);
  let release;
  const wait=new Promise(resolve=>{release=resolve;});
  const jobs=[];
  try{
    for(let i=0;i<3;i++)jobs.push(storeUploadedImage(Buffer.from('photo'),{...f,
      destination:path.join(f.uploads,i+'.webp'),convert:async args=>{
        await wait;await fs.writeFile(args.at(-1),'converted');
      }}));
    await assert.rejects(storeUploadedImage(Buffer.from('extra'),{...f,
      convert:async()=>assert.fail('must not convert')}),error=>error.statusCode===503);
  }finally{release();await Promise.all(jobs);}
  assert.deepEqual((await fs.readdir(f.uploads)).sort(),['0.webp','1.webp','2.webp']);
  assert.deepEqual(await fs.readdir(f.tempRoot),[]);
});

test('metadata-stripped output is size-checked locally before the final persistent copy',async t=>{
  const f=await uploadFixture(t);
  const bytes=Buffer.from('original with metadata');
  const convert=async args=>{
    assert.ok(args.includes('-strip'));
    assert.equal(args[1],'-auto-orient');
    assert.equal(path.dirname(path.dirname(args[0])),f.tempRoot);
    assert.deepEqual(await fs.readdir(f.uploads),[]);
    await fs.writeFile(args.at(-1),'webp');
  };
  await assert.rejects(storeUploadedImage(bytes,{...f,fallbackDestination:null,
    stripMetadata:true,maxOutputBytes:3,convert}),error=>error.statusCode===507);
  assert.deepEqual(await fs.readdir(f.uploads),[]);
  assert.deepEqual(await fs.readdir(f.tempRoot),[]);
  const result=await storeUploadedImage(bytes,{...f,fallbackDestination:null,
    stripMetadata:true,maxOutputBytes:4,convert});
  assert.equal(result.sizeBytes,4);
  assert.deepEqual(await fs.readdir(f.uploads),['product.webp']);
  assert.deepEqual(await fs.readdir(f.tempRoot),[]);
});
test('metadata stripping never allows original fallback and empty capped output is rejected',async t=>{
  const f=await uploadFixture(t);
  const bytes=Buffer.from('original');
  await assert.rejects(storeUploadedImage(bytes,{...f,stripMetadata:true,
    convert:async()=>assert.fail('must not convert')}),/metadata-stripping guarantee/);
  await assert.rejects(storeUploadedImage(bytes,{...f,fallbackDestination:null,
    stripMetadata:true,maxOutputBytes:10,convert:async args=>fs.writeFile(args.at(-1),'')}),
    error=>error.statusCode===507);
  assert.deepEqual(await fs.readdir(f.uploads),[]);
  assert.deepEqual(await fs.readdir(f.tempRoot),[]);
});

test('opt-in product cloud result publishes once, without original or local converter',async t=>{
  const f=await uploadFixture(t);
  const bytes=Buffer.from('original photo'),finished=Buffer.from('verified cloud result');
  const result=await storeUploadedImage(bytes,{...f,fallbackDestination:null,
    remoteConvert:async(raw,options)=>{
      assert.deepEqual(raw,bytes);
      assert.deepEqual(options,{extension:'jpg',resize:'800x800>',quality:'85'});
      const work=await fs.readdir(f.tempRoot);
      assert.equal(work.length,1);
      assert.deepEqual(await fs.readdir(path.join(f.tempRoot,work[0])),[]);
      return finished;
    },convert:async()=>assert.fail('local conversion must not run')});
  assert.equal(result.path,f.destination);
  assert.deepEqual(await fs.readFile(f.destination),finished);
  assert.deepEqual(await fs.readdir(f.tempRoot),[]);
});
test('unavailable cloud uses local conversion and private photo options never call the pilot',async t=>{
  const f=await uploadFixture(t);let remoteCalls=0,localCalls=0;
  const remoteConvert=async()=>{remoteCalls++;throw Error('offline');};
  const convert=async args=>{localCalls++;assert.deepEqual(await fs.readFile(args[0]),Buffer.from('photo'));await fs.writeFile(args.at(-1),'local');};
  await storeUploadedImage(Buffer.from('photo'),{...f,fallbackDestination:null,remoteConvert,convert});
  assert.equal(remoteCalls,1);assert.equal(localCalls,1);
  await storeUploadedImage(Buffer.from('photo'),{...f,remoteConvert,convert});
  await storeUploadedImage(Buffer.from('photo'),{...f,fallbackDestination:null,stripMetadata:true,maxOutputBytes:10,remoteConvert,convert});
  assert.equal(remoteCalls,1);assert.equal(localCalls,3);
  assert.deepEqual(await fs.readdir(f.tempRoot),[]);
});
