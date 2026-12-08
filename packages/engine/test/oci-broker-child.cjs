'use strict';

const Module = require('module');
const fs = require('fs');
const path = require('path');
const ts = require('typescript');

const originalResolve = Module._resolveFilename;
Module._resolveFilename = function resolveEngineTs(request, parent, isMain, options) {
  if (typeof request === 'string' && request.startsWith('.')) {
    const base = path.resolve(path.dirname(parent && parent.filename ? parent.filename : __filename), request);
    for (const candidate of [base, `${base}.ts`, `${base}.js`, `${base}.json`]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  return originalResolve.call(this, request, parent, isMain, options);
};

require.extensions['.ts'] = function compileTypeScript(module, filename) {
  const source = fs.readFileSync(filename, 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: filename,
  });
  module._compile(output.outputText, filename);
};

const { generateEd25519KeyPair, publicKeyPemFromBase64Url } = require('../src/sandbox/oci-broker-auth.ts');
const { FakeOciRuntime } = require('../src/sandbox/oci-runtime.ts');
const { RuntimeBrokerServer } = require('../src/sandbox/oci-runtime-broker.ts');

function write(msg) {
  fs.writeSync(1, `${msg}\n`);
}

async function main() {
  const [mode, stateDir, socketPath] = process.argv.slice(2);
  if (mode === 'serve') {
    const cp = generateEd25519KeyPair();
    const broker = new RuntimeBrokerServer({
      stateDir,
      socketPath,
      runtime: new FakeOciRuntime({ imageDigest: `sha256:${'ab'.repeat(32)}` }),
      controlPlanePublicKeyPem: publicKeyPemFromBase64Url(cp.publicKeyBase64Url),
      allowSameUidCooperativeMode: true,
      sweeperIntervalMs: 0,
    });
    const started = await broker.start();
    write(`READY ${started.epoch}`);
    process.on('SIGTERM', () => {
      void broker.shutdown().then(() => process.exit(0));
    });
    await new Promise(() => {});
  }
  write('ERROR unknown mode');
  process.exitCode = 1;
}

main().catch((err) => {
  write(`ERROR ${err && err.message ? err.message : 'failed'}`);
  process.exitCode = 1;
});
