/** Keep retrying transient failures without hammering a stalled transport. */
export function nextRetry(previous=0) {
  const failures=Math.min(7,previous+1);
  const delay=Math.min(60000,1000*2**(failures-1));
  return {failures,delay,at:Date.now()+delay};
}
