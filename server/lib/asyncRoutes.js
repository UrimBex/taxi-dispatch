// Express 4 does not catch a rejected promise from an async route handler: the rejection goes unhandled and Node
// terminates the whole process — every rider, driver and dispatcher disconnected because ONE request hit a database
// error (a double-tapped "Add staff" button was enough). wrapRouter() makes any error from an async handler go to
// Express's error middleware instead (see server/index.js), so a bad request fails alone.
'use strict';

function wrapRouter(router) {
  for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
    const original = router[method].bind(router);
    router[method] = (path, ...handlers) => original(path, ...handlers.map(h =>
      typeof h === 'function' && h.length < 4 ? (req, res, next) => Promise.resolve().then(() => h(req, res, next)).catch(next) : h));
  }
  return router;
}

module.exports = { wrapRouter };
