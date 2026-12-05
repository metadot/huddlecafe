/**
 * The canonical palette of each theme, as published by the project it comes from.
 *
 * These are the seeds, not the shipped values. A published palette was chosen to colour
 * syntax in a terminal, where nothing has to carry small text on three different
 * surfaces at once, so a good many of these values cannot meet the contract in
 * DESIGN.md as stated. scripts/solve-themes.mjs walks each failing value along its own
 * hue until it passes, which keeps the theme recognisable while making it readable, and
 * scripts/emit-themes.mjs writes the result to src/styles/themes/.
 *
 * Edit a value here, never in the generated CSS. `make themes` regenerates.
 */
/**
 * The theme a page wears before one is resolved, and on any page that never gets one
 * (the login screen, an error page). Its values are also written into the
 * `:root:not([data-theme])` fallback in globals.css by the emitter.
 */
export const DEFAULT_ID = "tokyo-night";

export const RAW = {
 'tokyo-night': {label:'Tokyo Night', mode:'dark',
   canvas:'#16161e', surface:'#1a1b26', raised:'#292e42', line:'#2f344d',
   ink:'#c0caf5', ink2:'#a9b1d6', ink3:'#787fa8',
   accent:'#3d59a1', accentInk:'#ffffff', accentText:'#7aa2f7',
   open:'#9ece6a', ask:'#e0af68', shut:'#f7768e', alert:'#f7768e'},
 'catppuccin-mocha': {label:'Catppuccin Mocha', mode:'dark',
   canvas:'#181825', surface:'#1e1e2e', raised:'#313244', line:'#3d3f56',
   ink:'#cdd6f4', ink2:'#bac2de', ink3:'#8a90ab',
   accent:'#4c5fa8', accentInk:'#ffffff', accentText:'#89b4fa',
   open:'#a6e3a1', ask:'#f9e2af', shut:'#f38ba8', alert:'#f38ba8'},
 'gruvbox-dark': {label:'Gruvbox Dark', mode:'dark',
   canvas:'#1d2021', surface:'#282828', raised:'#3c3836', line:'#504945',
   ink:'#ebdbb2', ink2:'#d5c4a1', ink3:'#a89984',
   accent:'#427b58', accentInk:'#ffffff', accentText:'#8ec07c',
   open:'#b8bb26', ask:'#fabd2f', shut:'#fb4934', alert:'#fb4934'},
 'nord': {label:'Nord', mode:'dark',
   canvas:'#272c36', surface:'#2e3440', raised:'#3b4252', line:'#4c566a',
   ink:'#eceff4', ink2:'#d8dee9', ink3:'#a7b1c2',
   accent:'#81a1c1', accentInk:'#2e3440', accentText:'#88c0d0',
   open:'#a3be8c', ask:'#ebcb8b', shut:'#bf616a', alert:'#bf616a'},
 'everforest-dark': {label:'Everforest Dark', mode:'dark',
   canvas:'#272e33', surface:'#2d353b', raised:'#3d484d', line:'#4f585e',
   ink:'#d3c6aa', ink2:'#bdc3af', ink3:'#9da9a0',
   accent:'#3a6b63', accentInk:'#ffffff', accentText:'#83c092',
   open:'#a7c080', ask:'#dbbc7f', shut:'#e67e80', alert:'#e67e80'},
 'rose-pine': {label:'Rosé Pine', mode:'dark',
   canvas:'#191724', surface:'#1f1d2e', raised:'#26233a', line:'#363048',
   ink:'#e0def4', ink2:'#c9c4e0', ink3:'#908caa',
   accent:'#31748f', accentInk:'#ffffff', accentText:'#9ccfd8',
   open:'#9ccfd8', ask:'#f6c177', shut:'#eb6f92', alert:'#eb6f92'},

 // --- light ---
 'tokyo-day': {label:'Tokyo Day', mode:'light',
   canvas:'#e1e2e7', surface:'#f0f0f5', raised:'#dcdee3', line:'#c4c8da',
   ink:'#3760bf', ink2:'#4e5a86', ink3:'#6a729a',
   accent:'#2e7de9', accentInk:'#ffffff', accentText:'#2e7de9',
   open:'#587539', ask:'#8c6c3e', shut:'#c64343', alert:'#c64343'},
 'catppuccin-latte': {label:'Catppuccin Latte', mode:'light',
   canvas:'#e6e9ef', surface:'#eff1f5', raised:'#dce0e8', line:'#bcc0cc',
   ink:'#4c4f69', ink2:'#5c5f77', ink3:'#7c7f93',
   accent:'#1e66f5', accentInk:'#ffffff', accentText:'#1e66f5',
   open:'#40a02b', ask:'#df8e1d', shut:'#d20f39', alert:'#d20f39'},
 'gruvbox-light': {label:'Gruvbox Light', mode:'light',
   canvas:'#f9f5d7', surface:'#fbf1c7', raised:'#ebdbb2', line:'#d5c4a1',
   ink:'#3c3836', ink2:'#504945', ink3:'#7c6f64',
   accent:'#427b58', accentInk:'#ffffff', accentText:'#427b58',
   open:'#79740e', ask:'#b57614', shut:'#9d0006', alert:'#9d0006'},
 'nord-snow': {label:'Nord Snow Storm', mode:'light',
   canvas:'#e5e9f0', surface:'#eceff4', raised:'#d8dee9', line:'#c2cad8',
   ink:'#2e3440', ink2:'#3b4252', ink3:'#596273',
   accent:'#5e81ac', accentInk:'#ffffff', accentText:'#5e81ac',
   open:'#4f7942', ask:'#8a6d1f', shut:'#a3434c', alert:'#a3434c'},
 'everforest-light': {label:'Everforest Light', mode:'light',
   canvas:'#f2efdf', surface:'#fdf6e3', raised:'#efebd4', line:'#ddd8c0',
   ink:'#5c6a72', ink2:'#5c6a72', ink3:'#829181',
   accent:'#3a7a65', accentInk:'#ffffff', accentText:'#3a7a65',
   open:'#8da101', ask:'#dfa000', shut:'#f85552', alert:'#f85552'},
 'rose-pine-dawn': {label:'Rosé Pine Dawn', mode:'light',
   canvas:'#faf4ed', surface:'#fffaf3', raised:'#f2e9e1', line:'#dfd8d2',
   ink:'#575279', ink2:'#6a6386', ink3:'#797593',
   accent:'#286983', accentInk:'#ffffff', accentText:'#286983',
   open:'#56949f', ask:'#ea9d34', shut:'#b4637a', alert:'#b4637a'},
};
