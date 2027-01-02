// Takes the place of WPT's own file: keeps the results where tests/wpt/worker.ts reads them
setup({ output: false });
add_completion_callback(function (tests, status) {
  window.__wptDone = JSON.stringify({ status: status.status, message: status.message, tests: tests.map(function (t) { return [t.name, t.status, t.message]; }) });
});
