package app.boostline.logger.plugins;

import static org.junit.Assert.*;

import org.junit.Test;

/**
 * Regression test: the interface name regex must accept both legacy names
 * (eth0, en0, lo0) and Android's modern predictable naming (enxc417eb000000,
 * enx00e04c360001). Names from other subsystems (wlan0, pdp_ip0, rmnet0)
 * must be rejected.
 *
 * The regex "^(en|eth|usb|lo)\\w*" is used in BoostlineNetPlugin.
 * Java String.matches() implicitly anchors the pattern with ^...$, so
 * the pattern must include a trailing \w* wildcard.
 */
public class InterfaceNameFilterTest {

    private static final String INTERFACE_REGEX = "^(en|eth|usb|lo)\\w*";

    @Test
    public void legacyNames_match() {
        assertTrue("eth0",       "eth0".matches(INTERFACE_REGEX));
        assertTrue("en0",        "en0".matches(INTERFACE_REGEX));
        assertTrue("lo0",        "lo0".matches(INTERFACE_REGEX));
        assertTrue("usb0",       "usb0".matches(INTERFACE_REGEX));
    }

    @Test
    public void androidPredictableNames_match() {
        // Android 12+ predictable naming for USB/Ethernet: enxc417eb000000
        assertTrue("enxc417eb000000", "enxc417eb000000".matches(INTERFACE_REGEX));
        assertTrue("enx00e04c360001", "enx00e04c360001".matches(INTERFACE_REGEX));
        assertTrue("enxb8a000000001", "enxb8a000000001".matches(INTERFACE_REGEX));
    }

    @Test
    public void otherNames_rejected() {
        assertFalse("wlan0",     "wlan0".matches(INTERFACE_REGEX));
        assertFalse("pdp_ip0",   "pdp_ip0".matches(INTERFACE_REGEX));
        assertFalse("rmnet0",    "rmnet0".matches(INTERFACE_REGEX));
        assertFalse("rmnet_usb0","rmnet_usb0".matches(INTERFACE_REGEX));
        assertFalse("ppp0",      "ppp0".matches(INTERFACE_REGEX));
        assertFalse("tun0",      "tun0".matches(INTERFACE_REGEX));
        assertFalse("utun0",     "utun0".matches(INTERFACE_REGEX));
    }
}
