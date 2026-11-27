// Only the authenticated DSH owner can operate the console. Never fall back to loopback trust.
const PREFIX = '/formation';
const MAX_BODY_BYTES = 2 * 1024 * 1024;

function writeJson(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(body));
}

function problem(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

async function readJsonBody(req) {
  const type = req.headers['content-type'];
  if (typeof type !== 'string' || type.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    throw problem(415, 'ECONTENTTYPE', 'Expected application/json');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_BODY_BYTES) throw problem(413, 'EPAYLOADTOOLARGE', 'Request body too large');
    chunks.push(bytes);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (record(body) && typeof body.name === 'string' && record(body.arguments)) return body;
  } catch {
    // Malformed JSON and wrong shapes have the same response.
  }
  throw problem(400, 'EBADJSON', 'Expected a tool name and an arguments object');
}

export function registerFormationHttpRoutes(ctx, { svc, pluginVersion, resolveSessionCwd }) {
  const workspaceTools = new Map(Object.entries({
    // Only the native agent-tool invocation can bind the actual live planner.
    formation_plan_lock: (args) => svc.planLock({ ...args, actualPlannerModel: null, plannerAgentId: 'planner' }),
    formation_run: (args) => svc.executeRun({ ...args, isResume: false }),
    formation_resume: (args) => svc.executeRun({ ...args, isResume: true }),
    formation_review: (args) => svc.reviewRun(args),
    formation_apply: (args) => {
      if (args.dryRun === false && !args.previewToWork && args.confirmApply !== true) {
        throw problem(400, 'ECONFIRM', 'Explicit apply confirmation is required');
      }
      return svc.applyOutputs({ ...args, dryRun: args.dryRun !== false, requirePreview: !args.previewToWork });
    },
    formation_status: (args) => svc.getStatus(args),
    formation_cancel: (args) => svc.cancelRun(args),
    formation_close: (args) => svc.closeRun(args),
    formation_dashboard_get: (args) => svc.getDashboardView(args),
    formation_dashboard_artifact: (args) => svc.readDashboardArtifact(args),
    formation_dashboard_draft_plan: (args) => svc.draftPlanFromGoal(args),
    formation_report: (args) => svc.reportRun(args),
    blackboard_read: (args) => svc.blackboardRead(args),
    blackboard_post: (args) => svc.blackboardPost({ ...args, author: 'user' }),
    supervisor_inspect: (args) => svc.supervisorInspect(args),
    formation_budget_add: (args) => svc.addBudget(args),
  }));
  const settingsTools = new Map(Object.entries({
    formation_settings: () => svc.getSettingsView(),
    formation_settings_get: () => svc.getSettingsView(),
    formation_settings_save: (args) => svc.saveUserSettings(args),
    formation_settings_test: (args) => svc.testChannel(args),
    formation_settings_models: (args) => svc.listChannelModels(args),
  }));

  async function needSession(id) {
    const info = typeof id === 'string' && id ? await resolveSessionCwd(id) : null;
    if (!info?.cwd) throw problem(404, 'ESESSION', 'Open a DSH session with a working directory first');
    return info;
  }

  return ctx.webServer.register({
    kind: 'prefix', path: PREFIX,
    async handler(req, res) {
      let admission;
      try {
        admission = ctx.connection.admit({ headers: req.headers });
      } catch {
        writeJson(res, 503, { ok: false, error: { code: 'EUNAVAILABLE', message: 'DSH authentication is unavailable' } });
        return;
      }
      const peer = admission?.peer;
      if (!peer || peer.principal?.kind !== 'owner' || peer.signal?.aborted !== false || admission.rejection !== undefined) {
        const status = admission?.rejection === 401 ? 401 : 403;
        writeJson(res, status, { ok: false, error: { code: 'EFORBIDDEN', message: 'An authenticated DSH owner is required' } });
        return;
      }
      try {
        const url = new URL(req.url || '/', 'http://localhost');
        if (req.method === 'GET' && url.pathname === `${PREFIX}/api/context`) {
          const id = url.searchParams.get('sessionId');
          const session = id ? await needSession(id) : null;
          const settings = await svc.getSettingsView();
          writeJson(res, 200, {
            ok: true, pluginVersion, sessionId: session?.sessionId || '', sessionCwd: session?.cwd || '',
            recentWorkspaces: session ? [session.cwd] : [],
            dshProviders: settings.dshProviders || [], dshModels: settings.dshModels || [],
          });
          return;
        }
        if (req.method === 'GET' && url.pathname === `${PREFIX}/api/events`) {
          const session = await needSession(url.searchParams.get('sessionId'));
          const runId = url.searchParams.get('runId');
          const cursor = Number(req.headers['last-event-id'] || url.searchParams.get('after') || 0);
          if (!Number.isSafeInteger(cursor) || cursor < 0) throw problem(400, 'ECURSOR', 'Invalid event cursor');
          const ledger = await svc.getRunLedger({ workspaceRoot: session.cwd, runId });
          const initial = await ledger.read(cursor);
          if (peer.signal.aborted) throw problem(401, 'EFORBIDDEN', 'DSH owner connection has ended');
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'X-Content-Type-Options': 'nosniff',
          });
          res.flushHeaders?.();
          let last = cursor;
          let closed = false;
          let buffered = [];
          let waitingForDrain = false;
          const flush = () => {
            waitingForDrain = false;
            while (!closed && buffered.length && !waitingForDrain) sendFrame(buffered.shift());
          };
          const sendFrame = (data) => {
            if (waitingForDrain) {
              buffered.push(data);
              if (buffered.length > 1000) close();
            } else if (res.write(data) === false) {
              waitingForDrain = true;
              res.once?.('drain', flush);
            }
          };
          const emit = (event) => {
            if (closed || res.destroyed || event.seq <= last) return;
            const type = /^[a-z][a-z0-9/-]*$/.test(event.type) ? `event: ${event.type}\n` : '';
            sendFrame(`id: ${event.seq}\n${type}data: ${JSON.stringify(event)}\n\n`);
            last = event.seq;
          };
          let unsubscribe = () => {};
          const ping = setInterval(() => {
            if (!closed) sendFrame(': heartbeat\n\n');
          }, 15000);
          ping.unref?.();
          const close = () => {
            if (closed) return;
            closed = true;
            clearInterval(ping);
            buffered = [];
            res.removeListener?.('drain', flush);
            unsubscribe();
            peer.signal.removeEventListener('abort', close);
            if (!res.destroyed) res.end();
          };
          res.once?.('close', close);
          peer.signal.addEventListener('abort', close, { once: true });
          const pending = [];
          let replaying = true;
          unsubscribe = ledger.subscribe((event) => replaying ? pending.push(event) : emit(event));
          for (const event of initial.events) emit(event);
          try {
            for (const event of (await ledger.read(last)).events) emit(event);
            for (const event of pending) emit(event);
            replaying = false;
          } catch {
            close();
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === `${PREFIX}/api/tool`) {
          const body = await readJsonBody(req);
          if (peer.signal.aborted) throw problem(401, 'EFORBIDDEN', 'DSH owner connection has ended');
          const settings = settingsTools.get(body.name);
          const workspace = workspaceTools.get(body.name);
          if (!settings && !workspace) throw problem(400, 'EUNKNOWNTOOL', 'Unsupported console tool');
          const args = body.arguments;
          const session = workspace ? await needSession(body.sessionId) : null;
          const result = settings ? await settings(args) : await workspace({
            ...args, workspaceRoot: session.cwd, sessionId: session.sessionId, parent: undefined,
          });
          writeJson(res, 200, { ok: true, result });
          return;
        }
        throw problem(404, 'ENOTFOUND', 'Unknown formation route');
      } catch (e) {
        writeJson(res, e.status || 400, { ok: false, error: { code: e.code || 'EUNKNOWN', message: String(e.message || e) } });
      }
    },
  });
}
