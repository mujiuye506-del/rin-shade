"""No privileges, network changes or real config files needed."""
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
import vpn


class SwitchTest(unittest.TestCase):
    def setUp(self):
        self.up = {'one'}
        self.calls = []
        self.fail = set()
        self.names = ['one', 'two']
        self.enterContext(patch.object(vpn, 'active', lambda: self.up.copy()))
        self.enterContext(patch.object(vpn, 'quick', self.quick))

    def quick(self, command, name):
        self.calls.append((command, name))
        if (command, name) in self.fail:
            return False
        if command == 'up':
            self.assertFalse(self.up)
            self.up.add(name)
        else:
            self.up.remove(name)
        return True

    def test_switch_and_off(self):
        self.assertFalse(vpn.switch(['on', 'two'], self.names))
        self.assertEqual(self.calls, [('down', 'one'), ('up', 'two')])
        self.assertFalse(vpn.switch(['off', 'two'], self.names))
        self.assertFalse(self.up)

    def test_rejected(self):
        for args in [['on', '../two'], ['off', 'bad'], ['run', 'one'], ['on', 'two', 'x']]:
            self.assertTrue(vpn.switch(args, self.names))
        self.up = {'outside'}
        self.assertTrue(vpn.switch(['on', 'one'], self.names))
        self.assertFalse(self.calls)
        for invalid in ['../one', 'a\nb', 'x' * 16, '-h', 'x;id', '$(id)']:
            self.assertIsNone(vpn.NAME.fullmatch(invalid))

    def test_restore(self):
        self.fail.add(('up', 'two'))
        self.assertIn('已恢复', vpn.switch(['on', 'two'], self.names))
        self.assertEqual(self.up, {'one'})
        self.fail.add(('up', 'one'))
        self.assertIn('恢复失败', vpn.switch(['on', 'two'], self.names))

    def test_down_failure(self):
        self.fail.add(('down', 'one'))
        self.assertTrue(vpn.switch(['on', 'two'], self.names))
        self.assertEqual(self.calls, [('down', 'one')])


if __name__ == '__main__':
    unittest.main()
