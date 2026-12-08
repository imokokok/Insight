import { scheduled as runScheduled } from './scheduler';

const worker = { scheduled: runScheduled };

export default worker;
