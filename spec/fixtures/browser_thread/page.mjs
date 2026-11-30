import * as host from './host.mjs';

const cspViolations = [];
document.addEventListener('securitypolicyviolation', event => {
  cspViolations.push({
    directive: event.effectiveDirective,
    blockedURI: event.blockedURI,
  });
});

globalThis.titanThreadHost = {
  runScenario: (url, args, opts) => host.runScenario(url, args, opts),
  forceDisposeAll: () => host.forceDisposeAll(),
  violations: () => [...cspViolations],
  clearViolations: () => { cspViolations.length = 0; },
};
