package app.boostline.logger;

import com.getcapacitor.BridgeActivity;
import app.boostline.logger.plugins.BoostlineNetPlugin;
import app.boostline.logger.plugins.BoostlineDataPlugin;

import android.os.Bundle;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // Register the BoostlineNet native plugin for vehicle networking (ENET/HSFZ)
        registerPlugin(BoostlineNetPlugin.class);
        // Register the BoostlineData plugin for BMW DME data import (SQLite)
        registerPlugin(BoostlineDataPlugin.class);
    }
}
