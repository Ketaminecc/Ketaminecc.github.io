'use strict';

(function () {
  async function load() {
    if (window.KET && typeof window.KET.loadCatalog === 'function') {
      await window.KET.loadCatalog();
    }
  }

  document.addEventListener('DOMContentLoaded', load);
})();
