import { runningServer } from '../support/database';

export default () => runningServer().destroy();
