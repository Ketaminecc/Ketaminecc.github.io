/* Apply the saved mascot preference before the page paints. */
(function () {
  "use strict";

  try {
    if (window.localStorage.getItem("ketamine.mascots") === "off") {
      document.documentElement.dataset.mascots = "off";
    }
  } catch (error) {
    /* storage is unavailable in private mode */
  }
})();
