import { createApp } from 'vue'
import App from './App.vue'
import fileDrop from './lib/fileDrop.ts';
import loadDroppedGraph from './lib/loadDroppedGraph.ts';

createApp(App).mount('#app')
// When they drop a `.dot` file into the browser - let's load it.
fileDrop(document.body, loadDroppedGraph);