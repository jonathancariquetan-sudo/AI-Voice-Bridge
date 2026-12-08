import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, existsSync, mkdtempSync, rmSync, copyFileSync, mkdirSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('PWA build emits manifest and valid PNG dimensions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'voice-pwa-'));
  try {
    const config = readFileSync('netlify.toml','utf8');
    const command = config.match(/^\s*command\s*=\s*"([^"]+)"/m)?.[1];
    assert.ok(command);
    for (const file of ['index.html','app.js','conversation-machine.js','styles.css','manifest.webmanifest','service-worker.js','icon.svg','generate-icons.cjs']) copyFileSync(file,join(dir,file));
    execFileSync('sh',['-c',command],{cwd:dir});
    const pub=join(dir,'public');
    const manifest=JSON.parse(readFileSync(join(pub,'manifest.webmanifest'),'utf8'));
    assert.ok(manifest.name || manifest.short_name);
    assert.equal(manifest.display,'standalone');
    assert.equal(manifest.start_url,'./');
    assert.equal(manifest.scope,'./');
    assert.match(readFileSync(join(pub,'index.html'),'utf8'), /rel="manifest" href="manifest.webmanifest"/);
    for(const n of [192,512]){
      const icon=manifest.icons.find(i=>i.sizes===n+'x'+n);
      assert.ok(icon);
      const png=readFileSync(join(pub,icon.src));
      assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
      assert.equal(png.readUInt32BE(16),n);
      assert.equal(png.readUInt32BE(20),n);
    }
    for(const file of ['index.html','app.js','conversation-machine.js','styles.css','service-worker.js','icon.svg']) assert.ok(existsSync(join(pub,file)));
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
