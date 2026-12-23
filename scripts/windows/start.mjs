// The Scheduled Task runs this copy from the bridge's folder. launch.json names
// the installed release, so an update never changes the task.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
const runtime=path.dirname(fileURLToPath(import.meta.url));
const {app}=JSON.parse(fs.readFileSync(path.join(runtime,'launch.json'),'utf8'));
const {runService}=await import(pathToFileURL(path.join(app,'scripts','windows','service.mjs')));
await runService(runtime);
process.exit(0);
