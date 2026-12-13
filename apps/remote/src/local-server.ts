import { createLockSmithApp } from './app.js';

const port = Number(process.env.PORT ?? 8787);
const app = createLockSmithApp();

app.listen(port, () => {
  console.log(`LockSmith A2A 1.0 server listening on http://127.0.0.1:${port}/a2a/json-rpc`);
});
