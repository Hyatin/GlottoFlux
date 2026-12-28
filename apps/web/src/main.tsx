if (new URLSearchParams(location.search).has('probe')) void import('./probe.tsx');
else void import('./player.tsx');
export {};
