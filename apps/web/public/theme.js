try{const mode=localStorage.getItem('glottoflux.theme');document.documentElement.classList.toggle('night',mode==='dark'||(mode!=='light'&&matchMedia('(prefers-color-scheme:dark)').matches))}catch{}
