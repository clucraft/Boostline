package app.boostline.logger.plugins;

import static org.junit.Assert.*;

import org.junit.Test;

/**
 * Regression test: the interface name regex must accept WiFi (wlan0, swlan0), legacy
 * names (eth0, en0, lo0) and Android's modern predictable naming (enxc417eb000000,
 * enx00e04c360001). Cellular (rmnet0, pdp_ip0) and VPN (tun0, utun0) interfaces must
 * be rejected: they are not part of the vehicle network.
 *
 * The regex "^(wlan|swlan|en|eth|usb|lo)\\w*" is used in BoostlineNetPlugin.
 * Java String.matches() implicitly anchors the pattern with ^...$, so
 * the pattern must include a trailing \w* wildcard.
 */
public class InterfaceNameFilterTest {

    private static final String INTERFACE_REGEX = "^(wlan|swlan|en|eth|usb|lo)\\w*";

    @Test
    public void legacyNames_match() {
        assertTrue("eth0",       "eth0".matches(INTERFACE_REGEX));
        assertTrue("en0",        "en0".matches(INTERFACE_REGEX));
        assertTrue("lo0",        "lo0".matches(INTERFACE_REGEX));
        assertTrue("usb0",       "usb0".matches(INTERFACE_REGEX));
    }

    @Test
    public void wifiNames_match() {
        // Android WiFi is wlan0; swlan0 on dual-station chips. Rejecting these broke
        // auto-detection: the phone never reported its WiFi address.
        assertTrue("wlan0",      "wlan0".matches(INTERFACE_REGEX));
        assertTrue("swlan0",     "swlan0".matches(INTERFACE_REGEX));
        assertTrue("wlan1",      "wlan1".matches(INTERFACE_REGEX));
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
        assertFalse("pdp_ip0",   "pdp_ip0".matches(INTERFACE_REGEX));
        assertFalse("rmnet0",    "rmnet0".matches(INTERFACE_REGEX));
        assertFalse("rmnet_usb0","rmnet_usb0".matches(INTERFACE_REGEX));
        assertFalse("ccmni0",    "ccmni0".matches(INTERFACE_REGEX));
        assertFalse("ppp0",      "ppp0".matches(INTERFACE_REGEX));
        assertFalse("tun0",      "tun0".matches(INTERFACE_REGEX));
        assertFalse("utun0",     "utun0".matches(INTERFACE_REGEX));
    }
}
