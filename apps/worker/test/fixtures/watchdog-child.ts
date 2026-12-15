// Pretends to be a worker with a job running. "hang" blocks the whole process; "busy" keeps showing signs of life.
import { jobRunning, markAlive, startWatchdog } from '../../src/watchdog';

startWatchdog(0.05, 100); // 3 seconds of silence
jobRunning(1);
if (process.argv[2] === 'hang') {
  for (;;); // a blocked loop: not even timers run
} else if (process.argv[2] === 'idle') {
  jobRunning(-1); // no job: nothing to watch, however quiet
  setTimeout(() => process.exit(0), 5000);
} else {
  const beat = setInterval(markAlive, 200);
  setTimeout(() => { clearInterval(beat); process.exit(0); }, 5000);
}
