import { runEngineConformance } from '../conformance/suite.js';
import { fixture } from './fake-adapter.js';

runEngineConformance('会话运行时 + 模拟驱动', () => fixture());
runEngineConformance('会话运行时 + 仅必备能力', () => fixture(false));

