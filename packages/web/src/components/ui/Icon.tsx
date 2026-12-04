/** components/ui/Icon: moved to `components/kit/icon` (console redesign batch 1b); this re-export
 *  keeps every existing importer working. New code imports the kit module. */
export { Icon, type IconName, type IconProps } from '../kit/icon.js';
