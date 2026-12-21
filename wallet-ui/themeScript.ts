// Runs from the page's HTML before anything is drawn, so a dark wallet never flashes light while it loads.
// Kept apart from theme.tsx because the server-rendered layouts read it.
export const themeKey = "snap-theme";
export const themeScript = `try{if(localStorage.getItem("${themeKey}")==="dark")document.documentElement.dataset.theme="dark"}catch{}`;
