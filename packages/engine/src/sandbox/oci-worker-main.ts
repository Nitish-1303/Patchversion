import fs from 'fs';
import { BrokerOciRuntime } from './oci-broker-client';
import { controlPlaneSecretNames } from './oci-guest-policy';
import { OciWorker } from './oci-worker';

/**
 * Process entry for the OCI worker. Next.js does not import this module.
 * Workers refuse startup if control-plane secrets or DOCKER_HOST are present.
 * All container lifecycle commands go exclusively through BrokerOciRuntime.
 */

export async function runWorkerMain(argv: readonly string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string }> {
  const secrets = controlPlaneSecretNames(env);
  if (secrets.length > 0) {
    return {
      code: 2,
      stdout: `Refusing to start. Control-plane secret names: ${secrets.join(',')}`,
    };
  }
  if (typeof env.DOCKER_HOST === 'string' && env.DOCKER_HOST.trim() !== '') {
    return {
      code: 2,
      stdout: 'Refusing to start. Worker processes must not hold DOCKER_HOST.',
    };
  }
  const command = argv[0];
  if (command === 'probe') {
    const socketPath = argv[1] ?? env.TPB_BROKER_SOCKET;
    if (!socketPath) return { code: 1, stdout: 'A broker socket path is required.' };
    const broker = new BrokerOciRuntime({ socketPath, env });
    const probe = await broker.probe(`sha256:${'0'.repeat(64)}`);
    return {
      code: probe.acceptableDaemon ? 0 : 3,
      stdout: JSON.stringify({
        acceptableDaemon: probe.acceptableDaemon,
        daemonMode: probe.daemonMode,
        qualifiedIsolation: false,
      }),
    };
  }
  if (command === 'run') {
    const requestPath = argv[1];
    const socketPath = argv[2] ?? env.TPB_BROKER_SOCKET;
    const capabilityPath = argv[3];
    const workerKeyFile = argv[4] ?? (typeof env.TPB_WORKER_KEY_FILE === 'string' && env.TPB_WORKER_KEY_FILE.trim() !== '' ? env.TPB_WORKER_KEY_FILE.trim() : undefined);
    const capabilityToken = capabilityPath
      ? fs.readFileSync(capabilityPath, 'utf8').trim()
      : env.TPB_ADMISSION_CAPABILITY;
    if (!requestPath || !socketPath || !capabilityToken) {
      return { code: 1, stdout: 'A request file, broker socket path, and admission capability are required.' };
    }
    const broker = new BrokerOciRuntime({ socketPath, workerKeyFile, env });
    const worker = new OciWorker({ broker });
    const request = JSON.parse(fs.readFileSync(requestPath, 'utf8')) as unknown;
    const outcome = await worker.run(request, { capabilityToken });
    return {
      code: outcome.status === 'completed' ? 0 : 1,
      stdout: JSON.stringify({
        status: outcome.status,
        code: outcome.code,
        qualifiedIsolation: outcome.qualifiedIsolation,
        hostProcessFallback: outcome.hostProcessFallback,
        guestStarted: outcome.guestStarted,
        exitCode: outcome.exitCode,
      }),
    };
  }
  return {
    code: 1,
    stdout: 'Usage: probe <brokerSocket> | run <request.json> <brokerSocket> [capabilityFile] [workerKeyFile]',
  };
}

if (require.main === module) {
  runWorkerMain(process.argv.slice(2), process.env).then((result) => {
    process.stdout.write(`${result.stdout}\n`);
    process.exitCode = result.code;
  }).catch(() => {
    process.stderr.write('OCI worker failed closed.\n');
    process.exitCode = 1;
  });
}
