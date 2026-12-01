import { Copy, Stethoscope } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { parseRepo, repoListPath } from '../services/github';
import type { BrowserProbe, DiagnoseReport, TokenKind } from '../types/diagnose';
import { Alert, Button, ErrorAlert, Spinner } from './ui';

const KIND: Record<TokenKind, string> = { 'oauth-app': 'OAuth App token (gho_…)', 'github-app-user': 'GitHub App user token (ghu_…)', unknown: 'Unknown token type' };

/** Runs the exact request the repository list makes, from this browser, and reports what came back and how much of it parses. */
async function probeBrowserPath(client: ReturnType<typeof useAuth>['client']): Promise<BrowserProbe> {
  try {
    const res = await client.proxiedFetch(`/api/github${repoListPath(1)}`);
    const text = await res.text();
    let json: unknown;
    let error = res.ok ? undefined : text.slice(0, 200);
    try { json = JSON.parse(text); } catch { error ??= 'The response is not valid JSON.'; }
    const arr = Array.isArray(json) ? json : [];
    const parsed = arr.filter((x) => parseRepo(x) !== null).length;
    return {
      status: res.status, contentType: res.headers.get('content-type'), serverSaw: res.headers.get('x-zipora-upstream'), bytes: text.length,
      isArray: Array.isArray(json), items: arr.length, parsed, skipped: arr.length - parsed,
      firstItemFields: arr[0] && typeof arr[0] === 'object' ? Object.keys(arr[0] as object).slice(0, 12) : [], error,
    };
  } catch (e) {
    return { status: 0, contentType: null, serverSaw: null, bytes: 0, isArray: false, items: 0, parsed: 0, skipped: 0, firstItemFields: [], error: e instanceof Error ? e.message : String(e) };
  }
}

/** Asks the server to test GitHub access with the session token and shows exactly what GitHub answered. Safe to paste into a bug report. */
export function RepoDiagnostics({ repo, autoRun }: { repo?: string; autoRun?: boolean }) {
  const { client } = useAuth();
  const [state, setState] = useState<{ status: 'idle' | 'running' | 'done' | 'error'; report?: DiagnoseReport; browser?: BrowserProbe; error?: unknown }>({ status: 'idle' });
  const [copied, setCopied] = useState<'ok' | 'fail'>();

  const run = useCallback(async () => {
    setState({ status: 'running' });
    setCopied(undefined);
    try {
      const [report, browser] = await Promise.all([client.diagnose(repo), probeBrowserPath(client)]);
      // Compare the server's own view with what this browser received for the same listing.
      if (report.repos.status === 200 && report.repos.count > 0 && browser.parsed === 0) {
        report.diagnosis.push({ code: 'FRONTEND_PATH_MISMATCH', severity: 'error', message: `The server sees ${report.repos.count} repositories, but the list request made by this browser returned ${browser.status === 200 ? `${browser.items} usable items` : `HTTP ${browser.status}`}. The problem is on the browser → /api/github path (see "Browser → proxy" below).` });
      } else if (browser.status !== 200) {
        report.diagnosis.push({ code: 'BROWSER_PROXY_FAILED', severity: 'error', message: `The repository list request from this browser failed with HTTP ${browser.status}${browser.error ? `: ${browser.error}` : ''}.` });
      }
      setState({ status: 'done', report, browser });
    } catch (error) { setState({ status: 'error', error }); }
  }, [client, repo]);
  useEffect(() => { if (autoRun) void run(); }, [autoRun, run]);

  const r = state.report;
  const copy = async () => {
    try { await navigator.clipboard.writeText(JSON.stringify({ server: r, browser: state.browser }, null, 2)); setCopied('ok'); } catch { setCopied('fail'); }
  };

  return (
    <section aria-label="GitHub access diagnostics" className="space-y-3 rounded-lg border border-border bg-secondary/40 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 font-medium"><Stethoscope className="h-4 w-4" aria-hidden />GitHub access diagnostics{repo ? ` · ${repo}` : ''}</h3>
        {state.status !== 'running' && <Button size="sm" onClick={() => void run()}>{state.status === 'idle' ? 'Run diagnostics' : 'Run again'}</Button>}
      </div>
      {state.status === 'idle' && <p className="text-sm text-muted">Checks which GitHub account and permissions ZIPORA is using, and why repositories might be missing. Nothing is changed.</p>}
      {state.status === 'running' && <Spinner label="Asking GitHub" />}
      {state.status === 'error' && <ErrorAlert error={state.error} onRetry={() => void run()} />}
      {r && (
        <>
          <div className="space-y-2">
            {r.diagnosis.map((d) => <Alert key={d.code} tone={d.severity === 'error' ? 'danger' : d.severity === 'warn' ? 'warn' : 'success'} title={d.code}>{d.message}</Alert>)}
          </div>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">
            <dt className="text-muted">Signed in as</dt><dd>{r.user.login ? `@${r.user.login}` : '—'} {r.user.login && (r.user.matchesSession ? '(matches your session)' : '(DIFFERENT from your session)')}</dd>
            <dt className="text-muted">Token type</dt><dd>{KIND[r.token.kind]}</dd>
            <dt className="text-muted">Same token for every check</dt><dd>{r.token.sameTokenForAllCalls ? 'Yes' : 'No'} <span className="font-mono text-xs text-muted">({r.token.fingerprint})</span></dd>
            <dt className="text-muted">OAuth scopes</dt><dd className="break-words">{r.user.grantedScopes === null ? 'not reported by GitHub' : r.user.grantedScopes.length ? r.user.grantedScopes.join(', ') : 'none'}</dd>
            <dt className="text-muted">GET /user</dt><dd>HTTP {r.user.status}{r.user.message ? ` — ${r.user.message}` : ''}</dd>
            <dt className="text-muted">GET /user/repos</dt><dd>HTTP {r.repos.status}{r.repos.message ? ` — ${r.repos.message}` : ''}</dd>
            <dt className="text-muted">Repositories</dt><dd>{r.repos.count} ({r.repos.publicCount} public, {r.repos.privateCount} private){r.repos.truncated ? ', more not counted' : ''}{r.repos.sample.length ? <span className="block break-all font-mono text-xs text-muted">{r.repos.sample.join(', ')}</span> : null}</dd>
            {r.repoCheck && (<><dt className="text-muted">{r.repoCheck.name}</dt><dd>HTTP {r.repoCheck.status}{r.repoCheck.message ? ` — ${r.repoCheck.message}` : ''}{r.repoCheck.private !== undefined ? ` · ${r.repoCheck.private ? 'private' : 'public'}` : ''}{r.repoCheck.branches ? ` · branches: HTTP ${r.repoCheck.branches.status}${r.repoCheck.branches.count !== undefined ? ` (${r.repoCheck.branches.count})` : ''}` : ''}</dd></>)}
            {r.installations && (<><dt className="text-muted">App installations</dt><dd>HTTP {r.installations.status}{r.installations.count !== undefined ? ` · ${r.installations.count}` : ''}</dd></>)}
            {state.browser && (<><dt className="text-muted">Browser → proxy</dt><dd className="break-words">HTTP {state.browser.status || 'failed'} · {state.browser.items} items ({state.browser.parsed} readable{state.browser.skipped ? `, ${state.browser.skipped} unreadable` : ''}) · {state.browser.bytes} bytes{state.browser.serverSaw ? <span className="block font-mono text-xs text-muted">server: {state.browser.serverSaw}</span> : null}{state.browser.error ? <span className="block text-xs text-danger">{state.browser.error}</span> : null}</dd></>)}
            <dt className="text-muted">Rate limit left</dt><dd>{r.rateLimit.remaining ?? '—'}</dd>
          </dl>
          <Button size="sm" onClick={() => void copy()}><Copy className="h-4 w-4" aria-hidden />{copied === 'ok' ? 'Copied' : copied === 'fail' ? 'Copy failed' : 'Copy report'}</Button>
        </>
      )}
    </section>
  );
}
