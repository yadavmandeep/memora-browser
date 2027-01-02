// Takes the place of WPT's own file: hands what a person would do to tests/wpt/worker.ts
(function () {
  var last = 0, open = {};
  window.__wptCommands = [];
  window.__wptElements = {};
  window.__wptSettle = function (id, error) { var p = open[id]; delete open[id]; if (error) p[1](new Error(error)); else p[0](); };
  function command(what, element, keys) {
    var id = ++last;
    window.__wptElements[id] = element;
    window.__wptCommands.push({ id: id, what: what, keys: keys });
    return new Promise(function (resolve, reject) { open[id] = [resolve, reject]; });
  }
  test_driver_internal.in_automation = true;
  test_driver_internal.click = function (element) { return command('click', element); };
  test_driver_internal.send_keys = function (element, keys) { return command('keys', element, keys); };
  test_driver_internal.delete_all_cookies = function () { return command('cookies'); };
})();
