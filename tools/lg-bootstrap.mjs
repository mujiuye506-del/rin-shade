// Looking Glass bootstrap for Rin Shade.
// Import this module from the Looking Glass evaluator:
//   import('file:///tmp/rin-lg-bootstrap.mjs')
import Gio from 'gi://Gio';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const uuid = 'rin-shade@kagura';
const manager = Main.extensionManager;
const dir = Gio.File.new_for_path(
    `${global.userdatadir}/extensions/${uuid}`);

try {
    let extension = manager.lookup(uuid);
    if (!extension) {
        extension = manager.createExtensionObject(uuid, dir, 2);
        await manager.loadExtension(extension);
    }
    await manager._callExtensionEnable(uuid);
    print('rin-shade loaded');
} catch (e) {
    logError(e, 'rin-shade bootstrap');
    print(`rin-shade bootstrap failed: ${e}`);
}
