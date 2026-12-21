import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

export const directory = join(homedir(), '.jadedterminal', 'bridge');
export const credentials = join(directory, 'tokens.json');
export const port = 47831;
export const readTokens = () => JSON.parse(readFileSync(credentials, 'utf8'));
