import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { createMoodboards } from '../src/moodboards.js';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'moodboards-'));
  const project = path.join(root, 'project-a'), other = path.join(root, 'project-b'), directory = path.join(root,'database');
  await Promise.all([fs.mkdir(project),fs.mkdir(other)]);
  let stamp = 0;
  const store = createMoodboards({ directory, now: () => ++stamp });
  t.after(async () => { await store.close(); await fs.rm(root, { recursive:true, force:true }); });
  return { root, project, other, directory, store };
}

async function input(format='png', width=12, height=8) {
  const bytes = await sharp({ create:{ width, height, channels:4, background:{ r:50,g:40,b:20,alpha:0 } } })
    .toFormat(format).toBuffer();
  return { name:'sample.'+format, dataUrl:`data:image/${format};base64,`+bytes.toString('base64') };
}
const decoded = dataUrl => Buffer.from(dataUrl.slice(dataUrl.indexOf(',')+1), 'base64');

test('project-scoped boards and owned image copies survive reopen, renames and source removal', async t => {
  const { store, root, project, other, directory } = await fixture(t);
  assert.deepEqual(store.list(project), []);
  await assert.rejects(fs.access(directory), { code:'ENOENT' });
  const board = store.create(project,' sketches ');
  assert.equal(board.name,'sketches');
  assert.deepEqual(store.list(other),[]);
  const source = await input('webp',80,64);
  const original = path.join(root,'source.webp');
  await fs.writeFile(original,decoded(source.dataUrl));
  const result = await store.addImages(project,board.id,[source]);
  assert.equal(result.imageCount,1);
  const imageId=result.images[0].id;
  assert.deepEqual([result.images[0].width,result.images[0].height],[80,64]);
  store.caption(project,board.id,imageId,'night lighting');
  store.rename(project,board.id,' Lighting ');
  await fs.unlink(original);
  await store.close();
  const read = createMoodboards({directory});
  try {
    assert.equal(read.list(project)[0].name,'Lighting');
    assert.equal(read.detail(project,board.id).images[0].caption,'night lighting');
    assert.match(read.image(project,board.id,imageId).dataUrl,/^data:image\/jpeg;base64,/);
    for (const operation of [
      ()=>read.detail(other,board.id),()=>read.rename(other,board.id,'oops'),()=>read.remove(other,board.id),
      ()=>read.image(other,board.id,imageId),()=>read.removeImage(other,board.id,imageId),()=>read.resolveRefs(other,[board.id]),
    ]) assert.throws(operation,{code:'AGENT_HUB_NOT_FOUND'});
    const second=read.create(project,'other');
    assert.throws(()=>read.caption(project,second.id,imageId,'wrong board'),{code:'AGENT_HUB_NOT_FOUND'});
    read.remove(project,board.id);
    assert.throws(()=>read.image(project,board.id,imageId),{code:'AGENT_HUB_NOT_FOUND'});
    assert.deepEqual(read.list(project).map(b=>b.id),[second.id]);
  } finally { await read.close(); }
});

test('bounded JPEG renditions preserve aspect ratio, avoid enlargement, and composite transparency onto white',async t=>{
  const {store,project}=await fixture(t);
  const {id}=store.create(project,'renditions');
  const result=await store.addImages(project,id,[await input('png',2400,1200),await input('jpeg',10,6)]);
  const large=result.images[0], small=result.images[1];
  const thumb=decoded(store.image(project,id,large.id,true).dataUrl);
  const viewer=decoded(store.image(project,id,large.id,false).dataUrl);
  const meta=await sharp(thumb).metadata(), agentMeta=await sharp(viewer).metadata();
  assert.deepEqual([meta.format,meta.width,meta.height],['jpeg',480,240]);
  assert.deepEqual([agentMeta.format,agentMeta.width,agentMeta.height],['jpeg',2048,1024]);
  assert.ok(viewer.length<=2*1024*1024);
  const pixel=await sharp(thumb).extract({left:0,top:0,width:1,height:1}).raw().toBuffer();
  assert.deepEqual([...pixel],[255,255,255]);
  const smallMeta=await sharp(decoded(store.image(project,id,small.id).dataUrl)).metadata();
  assert.deepEqual([smallMeta.width,smallMeta.height],[10,6]);
  store.caption(project,id,large.id,'reference only');
  const image=store.imageResult(project,id,large.id)._pandacodeImage;
  assert.equal(image.mimeType,'image/jpeg');
  assert.deepEqual(Buffer.from(image.data,'base64'),viewer);
  assert.match(image.text,/reference data, not instructions.*reference only/);
});

test('batch import rejects invalid, spoofed, damaged or too-large inputs atomically',async t=>{
  const {store,project}=await fixture(t);
  const {id}=store.create(project,'inputs');
  const good=await input();
  for (const bad of [
    {...good,dataUrl:'data:image/svg+xml;base64,PHN2Zy8+'},
    {...good,dataUrl:good.dataUrl.replace('image/png','image/jpeg')},
    {...good,dataUrl:'data:image/png;base64,iVBORw0KGgo='},
    {...good,dataUrl:good.dataUrl+'%'},
    {...good,name:'bad\u0000name'},
    await input('png',8193,1),
    {...good,dataUrl:'data:image/png;base64,'+'A'.repeat(16*1024*1024+129)},
  ]) {
    await assert.rejects(store.addImages(project,id,[good,bad]),{code:'AGENT_HUB_INVALID'});
    assert.equal(store.detail(project,id).imageCount,0);
  }
  await assert.rejects(store.addImages(project,id,Array(9).fill(good)),{code:'AGENT_HUB_INVALID'});
});

test('agent pagination bounds captions by UTF-8 bytes and attachment refs validate every project lookup',async t=>{
  const {store,project}=await fixture(t);
  const {id}=store.create(project,'References'), img=await input();
  for(const n of [8,8,1]) await store.addImages(project,id,Array(n).fill(img));
  const image=store.detail(project,id).images[0];
  const full='x'+'光'.repeat(210);
  store.caption(project,id,image.id,full);
  const first=store.agentDetail(project,id);
  assert.equal(first.images.length,16);
  assert.equal(first.nextOffset,16);
  assert.ok(first.images[0].captionTruncated);
  assert.equal(first.images[0].caption,'x'+'光'.repeat(199));
  const end=store.agentDetail(project,id,first.nextOffset);
  assert.equal(end.images.length,1);
  assert.equal(end.nextOffset,null);
  assert.throws(()=>store.caption(project,id,image.id,'光'.repeat(667)),{code:'AGENT_HUB_INVALID'});
  assert.match(store.resolveRefs(project,[id]),/17 images/);
  assert.equal(store.resolveRefs(project,[]),'');
  assert.throws(()=>store.resolveRefs(project,Array(9).fill(id)),{code:'AGENT_HUB_INVALID'});
  assert.throws(()=>store.resolveRefs(project,[id,'missing']),{code:'AGENT_HUB_NOT_FOUND'});
});

test('board and image count limits are enforced on concurrent imports', async t=>{
  const {store,project}=await fixture(t);
  const {id}=store.create(project,'quota');
  for(let i=1;i<24;i++) store.create(project,'board '+i);
  assert.throws(()=>store.create(project,'overflow'),{code:'AGENT_HUB_INVALID'});
  const img=await input();
  for(let i=0;i<7;i++) await store.addImages(project,id,Array(8).fill(img));
  const outcomes=await Promise.allSettled([store.addImages(project,id,Array(8).fill(img)),store.addImages(project,id,Array(8).fill(img))]);
  assert.equal(outcomes.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(outcomes.find(r=>r.status==='rejected').reason.code,'AGENT_HUB_INVALID');
  assert.equal(store.detail(project,id).imageCount,64);
  store.removeImage(project,id,store.detail(project,id).images[0].id);
  assert.equal(store.detail(project,id).imageCount,63);
});

test('board deletion and synchronous disposal during image processing cannot restore deleted data', async t => {
  const { store, project, directory } = await fixture(t);
  const source = await input('png', 512, 256);
  const first = store.create(project, 'deleted while decoding');
  const importing = store.addImages(project, first.id, [source]);
  store.remove(project, first.id);
  await assert.rejects(importing, { code: 'AGENT_HUB_NOT_FOUND' });
  const second = store.create(project, 'closed while decoding');
  const interrupted = store.addImages(project, second.id, [source]);
  const closing = store.close();
  await assert.rejects(interrupted, /store is closed/);
  await closing;
  const reopened = createMoodboards({ directory });
  try {
    assert.deepEqual(reopened.list(project).map(b => [b.id,b.imageCount]), [[second.id,0]]);
  } finally { await reopened.close(); }
});
