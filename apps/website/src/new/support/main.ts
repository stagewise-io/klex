import '../base.css';
import '../navigation.css';
import './support.css';

import { localizePageTitles } from '@/i18n';

import { createTelemetry } from '../telemetry';
import { supportMarkup } from './markup';

const app = document.getElementById('app');
if (!app) throw new Error('The website root is missing.');
if (!app.hasChildNodes()) app.innerHTML = supportMarkup;

localizePageTitles();
void createTelemetry().initialize();
