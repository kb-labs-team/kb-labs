import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createCandidateBundle } from '../../plugins/release/dist/shared/candidate-bundle.js';
import { prepareRcSmoke } from './prepare-rc-smoke.mjs';
const sha = b => createHash('sha256').update(b).digest('hex');

test('smoke uses sealed downloaded bundle and resolves nested Goreleaser binaries by digest', () => {
  const root=mkdtempSync(join(tmpdir(),'rc-contract-test-'));
  try {
    const dir=name=>{const p=join(root,name); mkdirSync(p,{recursive:true}); return p};
    const put=(p,v)=>writeFileSync(p, typeof v==='string'?v:JSON.stringify(v));
    const npm=dir('npm'), market=dir('market'), binaries=dir('bins/linux_amd64_v1');
    const packageBytes='package fixture', binaryBytes='launcher fixture';
    put(join(npm,'example-1.2.3.tgz'),packageBytes);
    put(join(npm,'manifest.json'),[{name:'example',version:'1.2.3',tarball:'example-1.2.3.tgz',sha256:sha(packageBytes)}]);
    put(join(market,'manifest.json'),[]);
    put(join(market,'marketplace-release-manifest.json'),{});
    put(join(binaries,'kb-create'),binaryBytes);
    const index=join(root,'index.json'), manifest=join(root,'binary.json');
    put(index,{platforms:[{id:'platform',version:'1.2.3'}]});
    put(manifest,{binaries:[{id:'kb-create',os:'linux',arch:'amd64',filename:'kb-create-linux-amd64',sha256:sha(binaryBytes)}]});
    const bundle=join(root,'bundle');
    const provenance=createCandidateBundle({candidateId:'platform-1.2.3-rc.1',commit:'a'.repeat(40),flow:'platform',version:'1.2.3',channel:'stable',
      gate:{policy:'release-cases',result:'passed',runId:'123'},workflowRunId:'123',artifactsDir:npm,releaseIndexPath:index,
      binaryManifestPath:manifest,marketplaceArtifactsDir:market,binariesDir:join(root,'bins'),outputDir:bundle});
    const intent={candidateId:'platform-1.2.3-rc.1',commit:'a'.repeat(40),runId:'123',bundleDigest:provenance.bundleDigest};
    const output=join(root,'output');
    const result=prepareRcSmoke({bundle,marketplace:market,output,intent});
    assert.equal(readFileSync(join(output,'kb-create'),'utf8'),binaryBytes);
    assert.equal(readFileSync(join(output,'candidate','binaries','kb-create-linux-amd64'),'utf8'),binaryBytes);
    assert.equal(sha(readFileSync(join(output,'release-index.json'))),result.indexSha256);
    assert.deepEqual(readFileSync(join(output,'candidate','release-index.json')),readFileSync(index));
    assert.throws(()=>prepareRcSmoke({bundle,marketplace:market,output:join(root,'bad'),intent:{...intent,bundleDigest:'b'.repeat(64)}}));
    put(join(market,'manifest.json'),[{tampered:true}]);
    assert.throws(()=>prepareRcSmoke({bundle,marketplace:market,output:join(root,'bad2'),intent}),/differs/);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('prepareRcSmoke stages release-index.json.sig when present and fails closed when key set without sig', () => {
  const root=mkdtempSync(join(tmpdir(),'rc-sig-test-'));
  const prevKey=process.env.KB_CREATE_RELEASE_INDEX_PUBLIC_KEY;
  try {
    const dir=name=>{const p=join(root,name); mkdirSync(p,{recursive:true}); return p};
    const put=(p,v)=>writeFileSync(p, typeof v==='string'?v:JSON.stringify(v));
    const npm=dir('npm'), market=dir('market'), binaries=dir('bins/linux_amd64_v1');
    const packageBytes='package fixture', binaryBytes='launcher fixture';
    put(join(npm,'example-1.2.3.tgz'),packageBytes);
    put(join(npm,'manifest.json'),[{name:'example',version:'1.2.3',tarball:'example-1.2.3.tgz',sha256:sha(packageBytes)}]);
    put(join(market,'manifest.json'),[]);
    put(join(market,'marketplace-release-manifest.json'),{});
    put(join(binaries,'kb-create'),binaryBytes);
    const index=join(root,'index.json'), manifest=join(root,'binary.json');
    put(index,{platforms:[{id:'platform',version:'1.2.3'}]});
    put(manifest,{binaries:[{id:'kb-create',os:'linux',arch:'amd64',filename:'kb-create-linux-amd64',sha256:sha(binaryBytes)}]});
    const unsignedBundle=join(root,'unsigned-bundle');
    const unsignedProv=createCandidateBundle({candidateId:'platform-1.2.3-rc.1',commit:'a'.repeat(40),flow:'platform',version:'1.2.3',channel:'stable',
      gate:{policy:'release-cases',result:'passed',runId:'123'},workflowRunId:'123',artifactsDir:npm,releaseIndexPath:index,
      binaryManifestPath:manifest,marketplaceArtifactsDir:market,binariesDir:join(root,'bins'),outputDir:unsignedBundle});
    process.env.KB_CREATE_RELEASE_INDEX_PUBLIC_KEY='AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
    assert.throws(
      ()=>prepareRcSmoke({bundle:unsignedBundle,marketplace:market,output:join(root,'out-missing-sig'),intent:{candidateId:'platform-1.2.3-rc.1',commit:'a'.repeat(40),runId:'123',bundleDigest:unsignedProv.bundleDigest}}),
      /release-index\.json\.sig/,
    );
  } finally {
    if (prevKey === undefined) delete process.env.KB_CREATE_RELEASE_INDEX_PUBLIC_KEY;
    else process.env.KB_CREATE_RELEASE_INDEX_PUBLIC_KEY = prevKey;
    rmSync(root,{recursive:true,force:true});
  }
});
