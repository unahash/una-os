(() => {
  const key = 'una-ui-theme';
  const themes = ['system', 'light', 'dark'];
  let choice = 'system';
  try {
    const saved = localStorage.getItem(key);
    if (themes.includes(saved)) choice = saved;
  } catch (_) {}

  const light = matchMedia('(prefers-color-scheme: light)');
  const apply = () => {
    const theme = choice === 'system' ? (light.matches ? 'light' : 'dark') : choice;
    const changed = document.documentElement.dataset.theme !== theme;
    document.documentElement.dataset.theme = theme;
    const button = document.getElementById('theme-toggle');
    if (button) {
      button.title = theme === 'light' ? button.dataset.labelDark : button.dataset.labelLight;
      button.setAttribute('aria-label', button.title);
    }
    document.querySelector('meta[name="theme-color"]').content = theme === 'light' ? '#f2efe6' : '#111820';
    if (changed) document.dispatchEvent(new Event('themechange'));
  };
  apply();
  if (light.addEventListener) light.addEventListener('change', apply);
  else light.addListener(apply);
  document.addEventListener('DOMContentLoaded', () => {
    apply();
    document.getElementById('theme-toggle').addEventListener('click', () => {
      choice = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
      apply();
      try { localStorage.setItem(key, choice); } catch (_) {}
    });
  });
})();
