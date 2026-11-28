package android.content;
public class ContextWrapper extends Context {
  public java.io.File getFilesDir(){throw new RuntimeException();}
  public java.io.File getCacheDir(){throw new RuntimeException();}
  public android.content.pm.ApplicationInfo getApplicationInfo(){throw new RuntimeException();}
  public android.content.res.AssetManager getAssets(){throw new RuntimeException();}
  public Object getSystemService(String n){throw new RuntimeException();}
}
