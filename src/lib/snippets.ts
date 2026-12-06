import { crontabFor } from '../../shared/schedule'
import type { Schedule } from '../../shared/types'

export interface Snippet {
  id: string
  label: string
  lang: string
  code: string
}

const javaUnit = (s: number) =>
  s % 86_400 === 0
    ? [s / 86_400, 'DAYS']
    : s % 3600 === 0
      ? [s / 3600, 'HOURS']
      : s % 60 === 0
        ? [s / 60, 'MINUTES']
        : [s, 'SECONDS']

/** Copy-paste integrations for one check's ping URL. */
export function buildSnippets(pingUrl: string, schedule: Schedule): Snippet[] {
  const cron = crontabFor(schedule)
  const curl = `curl -fsS -m 10 --retry 5 -o /dev/null`

  const springSchedule =
    schedule.kind === 'cron'
      ? // Spring cron has a leading seconds field; its @daily-style macros work as-is.
        `@Scheduled(cron = "${schedule.cronExpr.startsWith('@') ? schedule.cronExpr : `0 ${schedule.cronExpr}`}", zone = "${schedule.timezone}")`
      : (() => {
          const [n, unit] = javaUnit(schedule.periodSeconds)
          return `@Scheduled(fixedRate = ${n}, timeUnit = TimeUnit.${unit})`
        })()

  return [
    {
      id: 'curl',
      label: 'curl',
      lang: 'bash',
      code: [
        `# Success`,
        `${curl} ${pingUrl}`,
        ``,
        `# Signal the start (enables run-duration tracking), then the result`,
        `${curl} ${pingUrl}/start`,
        `${curl} ${pingUrl}/fail`,
        ``,
        `# Report an exit code (0 = success, anything else = failure)`,
        `${curl} ${pingUrl}/$?`,
        ``,
        `# Attach the last 10 KB of output as the run's log`,
        `./job.sh 2>&1 | tail -c 10000 | curl -fsS -m 10 --retry 5 --data-binary @- ${pingUrl}`,
      ].join('\n'),
    },
    {
      id: 'crontab',
      label: 'crontab',
      lang: 'crontab',
      code: cron === null ? '# Use an interval scheduler for this period, then add the curl ping to your job.' : [
        `# m h dom mon dow  command${schedule.kind === 'cron' ? `   (server clock must be ${schedule.timezone}, or set CRON_TZ)` : ''}`,
        ...(schedule.kind === 'cron' ? [`CRON_TZ=${schedule.timezone}`] : []),
        `${cron} /path/to/job.sh; ${curl} ${pingUrl}/$?`,
      ].join('\n'),
    },
    {
      id: 'github',
      label: 'GitHub Actions',
      lang: 'yaml',
      code: [
        `# Last step of the job. Store the URL as a repository secret (CRON_WATCH_URL).`,
        `- name: Report to Cron Watch`,
        `  if: always()`,
        `  run: curl -fsS -m 10 --retry 5 -o /dev/null "\${{ secrets.CRON_WATCH_URL }}/\${{ job.status == 'success' && '0' || '1' }}"`,
        ``,
        `# secrets.CRON_WATCH_URL = ${pingUrl}`,
      ].join('\n'),
    },
    {
      id: 'spring',
      label: 'Spring',
      lang: 'java',
      code: [
        `@Component`,
        `public class NightlyJob {`,
        `  private static final String PING = "${pingUrl}";`,
        `  private final RestClient http = RestClient.create();`,
        ``,
        `  ${springSchedule}`,
        `  public void run() {`,
        `    ping("/start", null);`,
        `    try {`,
        `      doWork();`,
        `      ping("", null);`,
        `    } catch (Exception e) {`,
        `      ping("/fail", e.toString());`,
        `      throw e;`,
        `    }`,
        `  }`,
        ``,
        `  /** Monitoring must never break the job itself. */`,
        `  private void ping(String suffix, String body) {`,
        `    try {`,
        `      http.post().uri(PING + suffix)`,
        `          .body(body == null ? "" : body)`,
        `          .retrieve().toBodilessEntity();`,
        `    } catch (Exception ignored) { }`,
        `  }`,
        `}`,
      ].join('\n'),
    },
    {
      id: 'node',
      label: 'Node',
      lang: 'js',
      code: [
        `const PING = '${pingUrl}'`,
        `const ping = (suffix = '', body) =>`,
        `  fetch(PING + suffix, { method: 'POST', body, signal: AbortSignal.timeout(10_000) }).catch(() => {})`,
        ``,
        `await ping('/start')`,
        `try {`,
        `  await runJob()`,
        `  await ping()`,
        `} catch (err) {`,
        `  await ping('/fail', String(err?.stack ?? err).slice(0, 10_000))`,
        `  throw err`,
        `}`,
      ].join('\n'),
    },
  ]
}
