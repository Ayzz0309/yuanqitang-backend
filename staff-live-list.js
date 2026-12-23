'use strict';

// A separate, lazy subscription per service + collection. Only call after
// authorizing the request. Never use these views for auth or write decisions.
function createStaffList(db, name, project, { idleMs = 10 * 60_000, timeoutMs = 15_000 } = {}) {
  let current;
  return async function readList() {
    let state = current;
    if (!state) {
      const query = db.collection(name);
      if (typeof query.onSnapshot !== 'function') return project(await query.get());

      let resolveReady, rejectReady;
      const ready = new Promise((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      });
      state = current = { ready };
      function close(error) {
        if (current !== state) return;
        current = undefined;
        clearTimeout(state.idle);
        clearTimeout(state.startup);
        if (error) {
          rejectReady(error);
          console.warn('[staff-list] subscription stopped', name, Number.isInteger(error.code) ? error.code : 'unknown');
        }
        state.stop?.();
      }
      state.close = close;
      state.startup = setTimeout(() => close(Object.assign(new Error('LIST_TIMEOUT'), { code: 4 })), timeoutMs);
      try {
        state.stop = query.onSnapshot(snapshot => {
          if (current !== state) return;
          try {
            state.rows = project(snapshot);
            clearTimeout(state.startup);
            resolveReady();
          } catch (error) { close(error); }
        }, close);
        if (current !== state) state.stop?.();
      } catch (error) { close(error); }
    }
    await state.ready;
    if (current !== state) throw new Error('LIST_CLOSED');
    clearTimeout(state.idle);
    state.idle = setTimeout(() => state.close(), idleMs);
    state.idle.unref?.();
    return state.rows;
  };
}

module.exports = { createStaffList };
