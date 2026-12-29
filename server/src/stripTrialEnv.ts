// 两个服务入口的首个依赖：先清理，再允许其他模块初始化或派生进程。
import { stripTrialEnv } from '../../shared/src/hubTrialGate.js';

stripTrialEnv(process.env);
