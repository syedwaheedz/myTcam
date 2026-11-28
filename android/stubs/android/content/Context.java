package android.content;
public abstract class Context {
  public static final String CONNECTIVITY_SERVICE = "connectivity";
  public abstract java.io.File getFilesDir();
  public abstract java.io.File getCacheDir();
  public abstract android.content.pm.ApplicationInfo getApplicationInfo();
  public abstract android.content.res.AssetManager getAssets();
  public abstract Object getSystemService(String name);
}
