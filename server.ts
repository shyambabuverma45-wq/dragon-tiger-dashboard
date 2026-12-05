import {startAgentServer} from './src/agent/serverApp.ts';

startAgentServer().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
