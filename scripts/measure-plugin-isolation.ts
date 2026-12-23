import { performance } from 'node:perf_hooks'
import assert from 'node:assert/strict'
import { runIsolated } from '../server/plugins/sandbox/run.ts'

// Keep every child alive until the last one is ready. RSS includes shared pages.
for (const count of [1, 10]) {
  const started = performance.now()
  const ready: number[] = []
  let release!: () => void
  const barrier = new Promise<void>(resolve => { release = resolve })
  const url = 'https://example.invalid/ready'
  const source = `export default async (ctx, url) => {
    await ctx.http.fetch(url)
    const start = performance.now()
    for (let i=0; i<10; i++) await ctx.http.fetch(url)
    return {rss: Deno.memoryUsage().rss, elapsed: performance.now()-start}
  }`
  const samples = await Promise.all(Array.from({length:count}, () => {
    let first = true
    return runIsolated({ source, args:url, timeoutMs:15000, get:{url, async execute(signal) {
      if (first) {
        first = false
        ready.push(performance.now()-started)
        if (ready.length === count) release()
        await Promise.race([barrier, new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once:true}))])
      }
      return new Response('ok')
    }}})
  }))
  let rss = 0, elapsed = 0
  for (const sample of samples) {
    assert(sample && typeof sample === 'object' && 'rss' in sample && 'elapsed' in sample)
    rss += Number(sample.rss)
    elapsed += Number(sample.elapsed)
  }
  console.log({count, readyMs:Math.round(Math.max(...ready)), totalRssMiB:Math.round(rss/1048576), meanRoundTripMs:+(elapsed/count/10).toFixed(3)})
}
