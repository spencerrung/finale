import '@fontsource/space-grotesk/700.css';
import '@fontsource-variable/inter';
import '@fontsource/jetbrains-mono/400.css';
import './styles/main.css';

import { initWasm } from './lib/wasm';
import { setupShow } from './show';

const finale = await initWasm();
await setupShow(finale, document.getElementById('show')!);
