import {existsSync} from 'node:fs';
import {startAgentServer} from './src/agent/serverApp.ts';

// Variables already set in the environment win over .env.
if (existsSync('.env')) process.loadEnvFile('.env');

startAgentServer().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
